// The debug adapter VS Code talks to, inline in the extension host. It owns the server and client processes of
// one session and passes DAP messages through to OpenDream's own adapter in the server, which connects back to a
// port we listen on. No vscode import here, so the tests can drive it from plain node.
import { EventEmitter } from 'events';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { DapEvent, DapMessage, DapRequest, DapResponse, OutputCategory, Reply } from './dap';
import { Child, Guard, killTree, start, StartOptions } from './proc';

const READY = '$opendream/ready';
const REBOOTING = '$opendream/rebooting';

const CONNECT_TIMEOUT = 120000;
const STOP_GRACE = 3000;

export interface SessionConfig {
    serverExe: string;
    /** Arguments before the server's own */
    serverPrefix?: string[];
    clientExe: string | null;
    clientArgs?: string[];
    json: string;
    cwd: string;
    serverPort: number;
    clients: number;
    serverCvars: string[];
    clientCvars: string[];
    breakOnRuntime: boolean;
    noDebug: boolean;
    stopOnEntry: boolean;
    endWhenClientsClose: boolean;
    hotReload: boolean;
}

/** Body of the server's ready event; boot goes up with each world.Reboot() */
export interface ReadyBody {
    gamePort?: number;
    boot?: number;
    json?: string;
}

export interface SessionEvents {
    ready: [body: ReadyBody];
    rebooting: [];
    ended: [sync: boolean];
}

interface GameClient {
    proc: Child;
    exited: boolean;
}

/** What VS Code sent the first server; the one after a world.Reboot() gets it again */
interface Setup {
    initialize: DapRequest | null;
    launch: DapRequest | null;
    breakpoints: Map<string | undefined, DapRequest>;
    functionBreakpoints: DapRequest | null;
    exceptions: DapRequest | null;
    done: DapRequest | null;
}

export class OdSession extends EventEmitter {
    readonly guard = new Guard();
    /** Run Without Debugging with hot reload: the session talks to the server's adapter itself */
    readonly internal: boolean;
    ended = false;

    private seq = 1;
    private server: Child | null = null;
    private clients: GameClient[] = [];
    private clientsStarted = false;
    private sock: net.Socket | null = null;
    private listener: net.Server | null = null;
    private connects = 0;
    private stopping = false;
    private exitCode = 0;
    private readonly pending: DapMessage[] = [];  // messages from before the server connected
    private readonly timers: NodeJS.Timeout[] = [];
    private reconnectTimer: NodeJS.Timeout | undefined;

    // Requests of the extension itself, by seq
    private readonly own = new Map<number, (r: Reply) => void>();
    private ownSeq = 1500000000;

    private readonly setup: Setup = {
        initialize: null, launch: null, breakpoints: new Map(), functionBreakpoints: null, exceptions: null, done: null,
    };
    private readonly replayed = new Set<number>();
    private replaySeq = 1000000000;
    private replaying = false;

    /** send goes to VS Code, log to the output channel */
    constructor(readonly cfg: SessionConfig, private readonly send: (msg: DapMessage) => void,
        readonly log: (line: string) => void = () => {}) {
        super();
        this.internal = cfg.noDebug && cfg.hotReload;
    }

    override on<K extends keyof SessionEvents>(name: K, listener: (...args: SessionEvents[K]) => void): this {
        return super.on(name, listener as (...args: any[]) => void);
    }

    override emit<K extends keyof SessionEvents>(name: K, ...args: SessionEvents[K]): boolean {
        return super.emit(name, ...args);
    }

    // --- to VS Code ---
    private event(name: string, body?: unknown): void {
        this.send({ seq: this.seq++, type: 'event', event: name, body });
    }

    private respond(req: DapRequest, body?: unknown, error?: string): void {
        const r: DapResponse = { seq: this.seq++, type: 'response', request_seq: req.seq, command: req.command, success: !error };
        if (error)
            r.message = error;
        if (body !== undefined)
            r.body = body;
        this.send(r);
    }

    output(text: string, category: OutputCategory = 'console'): void {
        this.event('output', { category, output: text.endsWith('\n') ? text : text + '\n' });
    }

    // --- from VS Code ---
    handle(msg: DapMessage): void {
        if (msg.type !== 'request')
            return;
        try {
            if (this.cfg.noDebug)
                this.handleNoDebug(msg);
            else
                this.handleDebug(msg);
        } catch (e) {
            this.respond(msg, undefined, (e as Error).message);
        }
    }

    private handleNoDebug(req: DapRequest): void {
        switch (req.command) {
            case 'initialize':
                this.respond(req, { supportsConfigurationDoneRequest: true, supportsTerminateRequest: true });
                this.event('initialized');
                break;
            case 'launch':
                if (this.internal)
                    this.startInternal();
                else
                    this.startServer(false);
                this.respond(req);
                break;
            case 'disconnect':
            case 'terminate':
                this.respond(req);
                this.stopFromHere('stopped');
                break;
            case 'threads':
                this.respond(req, { threads: [] });
                break;
            default:
                this.respond(req);
        }
    }

    private handleDebug(req: DapRequest): void {
        switch (req.command) {
            case 'initialize':
                req.arguments = { ...req.arguments, adapterID: 'opendream' };
                this.setup.initialize = req;
                this.startServer(true);
                break;
            case 'launch':
                req.arguments = { ...req.arguments, json_path: this.cfg.json, stopOnEntry: this.cfg.stopOnEntry };
                this.setup.launch = req;
                break;
            case 'setBreakpoints': {
                const source = req.arguments?.source;
                this.setup.breakpoints.set(source?.path || source?.name, req);
                break;
            }
            case 'setFunctionBreakpoints':
                this.setup.functionBreakpoints = req;
                break;
            case 'setExceptionBreakpoints':
                this.setup.exceptions = req;
                break;
            case 'configurationDone':
                this.setup.done = req;
                break;
            case 'disconnect':
            case 'terminate':
                if (!this.sock) {
                    this.respond(req);
                    this.stop('stopped');
                    return;
                }
                // The server shuts itself down; what's left after a grace time is killed
                this.stopping = true;
                this.timers.push(setTimeout(() => this.stop('stopped'), STOP_GRACE));
                break;
        }
        this.toServer(req);
    }

    /** Send the setup VS Code would send, with no breakpoints */
    private startInternal(): void {
        const req = (command: string, args: object): DapRequest => ({ seq: this.ownSeq++, type: 'request', command, arguments: args });
        const initialize = req('initialize', { adapterID: 'opendream', clientID: 'opendream-od', linesStartAt1: true,
            columnsStartAt1: true, pathFormat: 'path' });
        const launch = req('launch', { json_path: this.cfg.json, stopOnEntry: false, noDebug: true });
        const exceptions = req('setExceptionBreakpoints', { filters: [] });
        const done = req('configurationDone', {});
        Object.assign(this.setup, { initialize, launch, exceptions, done });
        for (const r of [initialize, launch, exceptions, done]) {
            this.own.set(r.seq, () => {});
            this.toServer(r);
        }
        this.startServer(true);
    }

    /** A request of the extension itself, like hotreload or reboot. It waits through a reboot for the new server. */
    serverRequest(command: string, args: object = {}, ms = 120000): Promise<Reply> {
        if (this.ended || this.cfg.noDebug && !this.internal)
            return Promise.resolve({ success: false, message: 'no debugger connection to the server' });
        return new Promise(resolve => {
            const seq = this.ownSeq++;
            const timer = setTimeout(() => {
                this.own.delete(seq);
                resolve({ success: false, message: `no answer to ${command} within ${ms / 1000} s` });
            }, ms);
            this.own.set(seq, r => {
                clearTimeout(timer);
                resolve(r);
            });
            this.toServer({ seq, type: 'request', command, arguments: args });
        });
    }

    /** A hot reload moves the code, so the line breakpoints are set again */
    resendBreakpoints(): void {
        for (const req of this.setup.breakpoints.values()) {
            const seq = this.ownSeq++;
            this.own.set(seq, r => {
                if (!r.success)
                    this.log(`[hot reload] setBreakpoints again failed: ${r.message}`);
            });
            this.toServer({ seq, type: 'request', command: req.command, arguments: req.arguments });
        }
    }

    private toServer(msg: DapMessage): void {
        if (!this.sock) {
            this.pending.push(msg);
            return;
        }
        const body = Buffer.from(JSON.stringify(msg), 'utf8');
        this.sock.write(`Content-Length: ${body.length}\r\n\r\n`);
        this.sock.write(body);
    }

    // --- from the server's adapter ---
    private fromServer(msg: DapMessage): void {
        if (msg.type === 'response')
            this.responseFromServer(msg);
        else if (msg.type === 'event')
            this.eventFromServer(msg);
    }

    private eventFromServer(msg: DapEvent): void {
        switch (msg.event) {
            case REBOOTING:
                this.emit('rebooting');
                return;
            case READY: {
                const body: ReadyBody = msg.body || {};
                this.startClients(body.gamePort);
                this.emit('ready', body);
                return;
            }
            case 'initialized':
                if (this.replaying)
                    return;
                break;
        }
        // Without the debugger VS Code only gets world.log and runtimes
        if (!this.internal || msg.event === 'output')
            this.send(msg);
    }

    private responseFromServer(msg: DapResponse): void {
        const done = this.own.get(msg.request_seq);
        if (done) {
            this.own.delete(msg.request_seq);
            done({ success: msg.success, body: msg.body, message: msg.message });
            return;
        }
        // VS Code had its answers to the setup from the first server
        if (this.replayed.delete(msg.request_seq)) {
            if (this.replayed.size === 0)
                this.replaying = false;
            if (!msg.success)
                this.output(`After world.Reboot(): ${msg.command} failed: ${msg.message}`, 'important');
            return;
        }
        if (msg.command === 'initialize' && msg.success) {
            for (const f of msg.body?.exceptionBreakpointFilters || []) {
                if (f.filter === 'runtimes')
                    f.default = this.cfg.breakOnRuntime;
            }
        }
        if (msg.command === 'disconnect' || msg.command === 'terminate')
            this.stopping = true;
        if (!this.internal)
            this.send(msg);
    }

    private readFrom(sock: net.Socket): void {
        let buf = Buffer.alloc(0);
        sock.on('data', chunk => {
            buf = Buffer.concat([buf, chunk]);
            while (true) {
                const headEnd = buf.indexOf('\r\n\r\n');
                if (headEnd < 0)
                    return;
                const m = /Content-Length:\s*(\d+)/i.exec(buf.toString('ascii', 0, headEnd));
                const end = headEnd + 4 + (m ? parseInt(m[1], 10) : 0);
                if (buf.length < end)
                    return;
                const body = buf.toString('utf8', headEnd + 4, end);
                buf = buf.subarray(end);
                try {
                    this.fromServer(JSON.parse(body));
                } catch (e) {
                    this.log(`[adapter] bad message: ${(e as Error).message}`);
                }
            }
        });
    }

    // --- processes ---
    private serverArgs(debugPort: number): string[] {
        const args = ['--cvar', `net.port=${this.cfg.serverPort}`, '--cvar', 'net.bindto=127.0.0.1'];
        if (debugPort)
            args.push('--cvar', `opendream.debug_adapter_launched=${debugPort}`);
        else
            args.push('--cvar', `opendream.json_path=${this.cfg.json}`);
        for (const c of this.cfg.serverCvars)
            args.push('--cvar', c);
        return args;
    }

    private startServer(debug: boolean): void {
        if (!debug) {
            this.spawnServer(0);
            return;
        }
        // Open for the whole session, as the server of a rebooted world connects to the same port
        const listener = net.createServer(sock => this.serverConnected(sock));
        this.listener = listener;
        listener.on('error', e => this.fail(`Debugger port: ${e.message}`));
        listener.listen(0, '127.0.0.1', () => this.spawnServer((listener.address() as net.AddressInfo).port));
        this.timers.push(setTimeout(() => {
            if (!this.connects)
                this.fail('The server did not connect to the debugger within 120 s; see the OpenDream output.');
        }, CONNECT_TIMEOUT));
    }

    private serverConnected(sock: net.Socket): void {
        if (this.sock || this.ended) {
            sock.destroy();
            return;
        }
        this.sock = sock;
        this.connects++;
        sock.setNoDelay(true);
        this.readFrom(sock);
        // A reset when the server dies; 'close' follows
        sock.on('error', e => this.log(`[adapter] ${e.message}`));
        sock.on('close', () => this.serverClosed());
        if (this.connects > 1)
            this.replaySetup();
        for (const m of this.pending.splice(0))
            this.toServer(m);
    }

    private serverClosed(): void {
        this.sock = null;
        if (this.stopping || this.ended) {
            this.stop('stopped');
            return;
        }
        // The server's host process lives on through a world.Reboot(). A crash ends it, and that ends the session.
        this.output('The server closed the debugger connection (world.Reboot()?): waiting for the new world.');
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
            if (!this.sock)
                this.fail('The server did not connect to the debugger again within 120 s; see the OpenDream output.');
        }, CONNECT_TIMEOUT);
        this.timers.push(this.reconnectTimer);
    }

    private replaySetup(): void {
        clearTimeout(this.reconnectTimer);
        this.replaying = true;
        const { initialize, launch, breakpoints, functionBreakpoints, exceptions, done } = this.setup;
        for (const req of [initialize, launch, ...breakpoints.values(), functionBreakpoints, exceptions, done]) {
            if (!req)
                continue;
            const seq = this.replaySeq++;
            this.replayed.add(seq);
            // BYOND's reboot doesn't pause, so no stop on entry this time
            const args = req === launch ? { ...req.arguments, stopOnEntry: false } : req.arguments;
            this.toServer({ seq, type: 'request', command: req.command, arguments: args });
        }
        this.log(`[session] world.Reboot(): the new server connected (connection ${this.connects}); setup sent again`);
        this.output('The world rebooted: the debugger is connected to the new world.');
    }

    /** Start a program. If that fails, at once or later, the session ends. */
    private tryStart(what: string, exe: string, args: string[], opts: StartOptions, onLine: (line: string) => void): Child | null {
        const failed = (e: Error) => this.fail(`Couldn't start the ${what}: ${e.message}`);
        try {
            const child = start(exe, args, opts, onLine);
            child.on('error', failed);
            return child;
        } catch (e) {
            failed(e as Error);
            return null;
        }
    }

    private spawnServer(debugPort: number): void {
        const exe = this.cfg.serverExe;
        const args = this.serverArgs(debugPort);
        this.log(`> ${exe} ${args.join(' ')}`);
        const server = this.tryStart('server', exe, args, { cwd: this.cfg.cwd, hidden: true, prefix: this.cfg.serverPrefix }, line => {
            this.log(`[server] ${line}`);
            if (!/Server Version .* -> Ready/.test(line))
                return;
            if (!debugPort)
                this.startClients();
            else  // older releases have no ready event, so the clients start a little later anyway
                this.timers.push(setTimeout(() => this.startClients(), 8000));
        });
        if (!server)
            return;
        this.server = server;
        this.guard.add(server.pid);
        server.on('exit', (code, signal) => {
            this.guard.remove(server.pid);
            this.log(`[server] exited with ${signal || `code ${code}`}`);
            if (!this.stopping && !this.ended) {
                // 128 + signal, as shells report it
                this.exitCode = code ?? 128 + os.constants.signals[signal!];
                this.output(`The server exited with ${signal || `code ${code}`}.`, 'important');
            }
            this.stop('server exited');
        });
    }

    private startClients(port = this.cfg.serverPort): void {
        if (this.clientsStarted || this.ended || !this.cfg.clientExe)
            return;
        this.clientsStarted = true;
        for (let i = 1; i <= this.cfg.clients; i++)
            this.startClient(this.cfg.clientExe, i, port);
    }

    private startClient(exe: string, number: number, port: number): void {
        const args = ['--connect', '--connect-address', `udp://127.0.0.1:${port}`];
        if (this.cfg.clients > 1)
            args.push('--username', `Player${number}`);
        for (const c of this.cfg.clientCvars)
            args.push('--cvar', c);
        args.push(...(this.cfg.clientArgs || []));
        this.log(`> ${exe} ${args.join(' ')}`);
        const proc = this.tryStart('client', exe, args, { cwd: path.dirname(exe) }, line => this.log(`[client${number}] ${line}`));
        if (!proc)
            return;
        const client: GameClient = { proc, exited: false };
        this.clients.push(client);
        this.guard.add(proc.pid);
        const gone = () => {
            client.exited = true;
            if (this.cfg.endWhenClientsClose && !this.ended && this.clients.every(c => c.exited))
                this.stopFromHere('the game window was closed');
        };
        proc.on('exit', code => {
            this.guard.remove(proc.pid);
            this.log(`[client${number}] exited with code ${code}`);
            // Helpers of the client's web view can outlive it
            killTree(proc.pid);
            gone();
        });
    }

    /** End the session from our side; the server gets a chance to shut down by itself */
    private stopFromHere(why: string): void {
        if (this.sock && !this.stopping) {
            this.stopping = true;
            this.toServer({ seq: 0, type: 'request', command: 'disconnect', arguments: { terminateDebuggee: true } });
            this.timers.push(setTimeout(() => this.stop(why), STOP_GRACE));
        } else {
            this.stop(why);
        }
    }

    private fail(text: string): void {
        this.exitCode = 1;
        this.output(text, 'important');
        this.stop(text);
    }

    /** Kill every process this session started and end it. Safe to call more than once. */
    private stop(why: string, sync = false): void {
        if (this.ended)
            return;
        this.ended = true;
        for (const t of this.timers)
            clearTimeout(t);
        this.log(`[session] ending: ${why}`);
        for (const c of this.clients) {
            if (!c.exited)
                killTree(c.proc.pid, sync);
        }
        killTree(this.server?.pid, sync);
        this.sock?.destroy();
        this.listener?.close();
        this.guard.stop(sync);
        for (const done of this.own.values())
            done({ success: false, message: 'the session ended' });
        this.own.clear();
        this.event('terminated');
        this.event('exited', { exitCode: this.exitCode });
        this.emit('ended', sync);
    }

    /** PIDs of the server and the clients */
    pids(): number[] {
        return [this.server?.pid, ...this.clients.map(c => c.proc.pid)].filter((p): p is number => !!p);
    }

    dispose(sync = false): void {
        this.stop('disposed', sync);
    }
}
