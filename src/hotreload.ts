// Compiles the game to a second json on save and has the server load it. Don't import vscode here, the tests run
// this in plain node.
import * as fs from 'fs';
import * as path from 'path';
import { Reply } from './dap';
import { compilerPath } from './paths';
import { Child, killTree, start } from './proc';
import { OdSession } from './session';

export const STATES = {
    reading: 'Compiling',
    idle: 'Hot reload on',
    reloading: 'Reloading',
    reboot: 'Reboot needed',
    rebuild: 'Rebuild needed',
    failed: 'Hot reload failed',
    off: 'Hot reload off',
};

export type HotReloadState = keyof typeof STATES;

export interface CompileDiagnostic {
    severity: 'error' | 'warning';
    code: string;
    file: string;
    line: number;
    column: number;
    message: string;
}

/** A change that can't be hot reloaded */
export interface ReloadProblem {
    file: string;
    line: number;
    message: string;
    needs: 'reboot' | 'rebuild';
}

export type ReloadResult =
    | { kind: 'applied' | 'refused'; counts: Record<string, number>; problems: ReloadProblem[] }
    | { kind: 'compileFailed' }
    | { kind: 'unsupported' }
    | { kind: 'failed'; error: string };

/** Omit a list to keep its current markers */
export interface ReloadDiagnostics {
    compile?: CompileDiagnostic[];
    problems?: ReloadProblem[];
}

export interface HotReloadOptions {
    compiler: string;
    compilerPrefix?: string[];
    compilerArgs: string[];
    incremental?: boolean;
    dme: string;
    json: string;
    debounceMs?: number;
    onState?(state: HotReloadState): void;
    onDiagnostics?(d: ReloadDiagnostics): void;
    onResult?(result: ReloadResult): void;
}

export interface HotReloadHost {
    request(command: string, args: object): Promise<Reply>;
    console(text: string): void;
    log(line: string): void;
    compilerStarted(pid: number | undefined): void;
    compilerEnded(pid: number | undefined): void;
}

interface CompileResult {
    status: 'ok' | 'failed' | 'cancelled';
    diagnostics: CompileDiagnostic[];
}

interface RunningCompiler {
    child: Child;
    cancelled: boolean;
}

const CODE = new Set(['.dm', '.dme', '.dmf', '.dmm', '.dmp', '.dms']);
export const RESOURCE = new Set(['.dmi', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ogg', '.wav', '.mp3', '.mid', '.midi',
    '.xm', '.mod', '.s3m', '.it', '.ttf', '.css', '.html', '.htm']);

const DIAG = /^(Error|Warning) (OD\d+) at (.+):(\d+):(\d+): (.*)$/;

function inside(dir: string, file: string): boolean {
    const rel = path.relative(dir, file);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function removeFile(file: string): void {
    try { fs.unlinkSync(file); } catch { /* not there */ }
}

// The server's counts and how we word them
const COUNTS = [
    ['procs', 'proc', 'changed'], ['procsAdded', 'proc', 'added'], ['procsRemoved', 'proc', 'removed'],
    ['types', 'type', 'added'], ['vars', 'var', 'added'], ['defaults', 'default value', 'changed'],
    ['resources', 'resource', 'changed'], ['interface', 'interface file', 'changed'],
];

export function countOf(n: number, noun: string): string {
    return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export class HotReload {
    state: HotReloadState = 'idle';

    private readonly dir: string;
    private readonly reloadJson: string;
    private readonly wrapper: string;  // a .dme for compilers without --output
    private compiler: RunningCompiler | null = null;
    private compileGen = 0;            // a newer save makes older compiles stale
    private timer: NodeJS.Timeout | undefined;
    private codeDirty = false;
    private busy = false;
    private again = false;
    private unsupported = false;
    private noOutputOption = false;
    private noVarLocations = false;
    private noIncremental = false;
    private disposed = false;

    constructor(private readonly opts: HotReloadOptions, private readonly host: HotReloadHost) {
        this.dir = path.dirname(opts.dme);
        this.reloadJson = path.join(this.dir, `${path.parse(opts.json).name}.hotreload.json`);
        const base = path.parse(opts.dme).name;
        this.wrapper = path.join(this.dir, `${base}.odhr.dme`);
    }

    /** The compiler writes here first */
    private get staged(): string {
        if (this.noOutputOption)
            return this.wrapper.replace(/dme$/, 'json');
        // Without .json in the name, DMCompiler uses the same <game>.cache as F5
        return this.wrapper.replace(/\.dme$/, '');
    }

    private setState(state: HotReloadState): void {
        this.state = state;
        this.opts.onState?.(state);
    }

    get enabled(): boolean {
        return this.state !== 'off';
    }

    setEnabled(on: boolean): void {
        if (on === this.enabled)
            return;
        if (on && this.unsupported) {
            this.host.console("Hot reload needs OpenDream v0.9.0 or newer.");
            return;
        }
        if (!on)
            this.cancel();
        this.setState(on ? 'idle' : 'off');
    }

    /** Called when a file is saved or a resource changes on disk. Returns false if hot reload ignores the file. */
    saved(file: string): boolean {
        if (!this.enabled || this.disposed || !inside(this.dir, file))
            return false;
        const ext = path.extname(file).toLowerCase();
        if (CODE.has(ext))
            this.codeDirty = true;
        else if (!RESOURCE.has(ext))
            return false;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.run().catch((e: Error) => this.fail(e.message));
        }, this.opts.debounceMs ?? 300);
        return true;
    }

    private async run(): Promise<void> {
        if (this.disposed || !this.enabled)
            return;
        if (this.busy) {
            this.again = true;
            return;
        }
        // A newer save cancels the running compile. Wait for the old process to exit before starting the next.
        const gen = ++this.compileGen;
        if (this.compiler)
            this.codeDirty = true;
        await this.killCompiler();
        if (gen !== this.compileGen || this.disposed)
            return;
        if (this.codeDirty) {
            this.codeDirty = false;
            this.setState('reading');
            const res = await this.compile();
            if (gen !== this.compileGen || this.disposed)
                return;
            this.opts.onDiagnostics?.({ compile: res.diagnostics });
            if (res.status !== 'ok') {
                this.host.console("The game didn't compile, so nothing was reloaded. Check the Problems panel.");
                this.setState('failed');
                this.opts.onResult?.({ kind: 'compileFailed' });
                return;
            }
        } else {
            // Only resources changed. The server reloads them when it gets the next boot's json.
            fs.copyFileSync(this.opts.json, this.reloadJson);
        }
        await this.sendReload();
    }

    private async sendReload(): Promise<void> {
        this.busy = true;
        this.setState('reloading');
        const reply = await this.host.request('hotreload', { json: this.reloadJson });
        this.busy = false;
        if (this.disposed)
            return;
        if (!reply.success && /Unknown request/i.test(reply.message || '')) {
            this.unsupported = true;
            this.host.console("Hot reload needs OpenDream v0.9.0 or newer.");
            this.setState('off');
            this.opts.onResult?.({ kind: 'unsupported' });
            return;
        }
        if (reply.success)
            this.finish(reply.body || {});
        else
            this.fail(reply.message || 'the server refused the request');
        if (this.again) {
            this.again = false;
            await this.run();
        }
    }

    private finish(body: any): void {
        const counts: Record<string, number> = body.counts || {};
        const problems = (body.problems || []).map((p: Partial<ReloadProblem>): ReloadProblem => ({
            file: p.file || '',
            line: p.line || 0,
            message: p.message || '',
            needs: p.needs === 'rebuild' ? 'rebuild' : 'reboot',
        }));
        const needs = problems.some((p: ReloadProblem) => p.needs === 'rebuild') ? 'rebuild' : 'reboot';
        this.opts.onDiagnostics?.({ problems });
        this.logResult(!!body.applied, counts, problems, needs);
        // Hot reload was turned off while the request was in flight
        if (this.enabled)
            this.setState(problems.length ? needs : 'idle');
        this.opts.onResult?.({ kind: body.applied ? 'applied' : 'refused', counts, problems });
    }

    private fail(error: string): void {
        this.host.console(`Hot reload failed: ${error}`);
        if (this.enabled)
            this.setState('failed');
        this.opts.onResult?.({ kind: 'failed', error });
    }

    private logResult(applied: boolean, counts: Record<string, number>, problems: ReloadProblem[], needs: string): void {
        if (applied) {
            const changes = COUNTS.filter(([key]) => counts[key])
                .map(([key, noun, verb]) => `${countOf(counts[key], noun)} ${verb}`).join(', ');
            this.host.console(changes ? `Reloaded the game (${changes}).` : 'Reloaded the game. Nothing changed.');
            return;
        }
        if (needs === 'rebuild')
            this.host.console("The changes weren't reloaded. Rebuild OpenDream and restart the game.");
        else
            this.host.console("The changes weren't reloaded. Reboot the world to get them.");
        for (const p of problems) {
            const line = p.line ? `:${p.line}` : '';
            const where = p.file ? `${p.file}${line}: ` : '';
            this.host.console(`  ${where}${p.message} (needs a ${p.needs})`);
        }
    }

    /** Compile into reloadJson. Retries without the options an older DMCompiler doesn't support. */
    private async compile(): Promise<CompileResult> {
        while (true) {
            const { code, lines, cancelled } = await this.runCompiler();
            if (cancelled) {
                removeFile(this.staged);
                return { status: 'cancelled', diagnostics: [] };
            }
            const unknown = (option: string) => code !== 0 && lines.some(l => l.includes(`Unknown arg '${option}'`));
            if (!this.noVarLocations && unknown('var-locations')) {
                this.host.log("[hot reload] this DMCompiler doesn't have --var-locations, so problems with vars have no line");
                this.noVarLocations = true;
                continue;
            }
            if (!this.noIncremental && unknown('incremental')) {
                this.host.console("This DMCompiler doesn't have --incremental, so hot reload compiles the whole game each time.");
                this.noIncremental = true;
                continue;
            }
            if (!this.noOutputOption && unknown('output')) {
                this.host.log("[hot reload] this DMCompiler doesn't have --output, using a wrapper .dme instead");
                this.noOutputOption = true;
                continue;
            }
            for (const l of lines)
                this.host.log(`[hot reload] ${l}`);
            const ok = code === 0 && fs.existsSync(this.staged);
            if (ok)
                fs.renameSync(this.staged, this.reloadJson);
            else
                removeFile(this.staged);
            return { status: ok ? 'ok' : 'failed', diagnostics: this.parse(lines) };
        }
    }

    private runCompiler(): Promise<{ code: number | null; lines: string[]; cancelled: boolean }> {
        const args = [...this.opts.compilerArgs];
        // Lets us report the line of var changes that need a reboot
        if (!this.noVarLocations)
            args.push('--var-locations');
        if (this.noOutputOption) {
            // DMCompiler names the json after the .dme, so compile a wrapper .dme with a different name
            fs.writeFileSync(this.wrapper, `#include "${path.basename(this.opts.dme)}"\n`);
            args.push(path.basename(this.wrapper));
        } else {
            if (this.opts.incremental && !this.noIncremental)
                args.push('--incremental');
            args.push('--output', this.staged, compilerPath(this.opts.dme));
        }
        removeFile(this.staged);
        this.host.log(`[hot reload] > ${this.opts.compiler} ${args.join(' ')}`);
        const lines: string[] = [];
        const child = start(this.opts.compiler, args, { cwd: this.dir, hidden: true, prefix: this.opts.compilerPrefix },
            line => lines.push(line));
        const running: RunningCompiler = { child, cancelled: false };
        this.compiler = running;
        this.host.compilerStarted(child.pid);
        return new Promise(resolve => {
            const finish = (code: number | null) => {
                if (this.compiler !== running)
                    return;
                this.compiler = null;
                this.host.compilerEnded(child.pid);
                if (this.noOutputOption)
                    removeFile(this.wrapper);
                resolve({ code, lines, cancelled: running.cancelled });
            };
            child.on('error', e => { lines.push(e.message); finish(-1); });
            child.on('close', finish);
        });
    }

    private parse(lines: string[]): CompileDiagnostic[] {
        const out: CompileDiagnostic[] = [];
        for (const l of lines) {
            const m = DIAG.exec(l.trim());
            if (!m)
                continue;
            out.push({
                severity: m[1] === 'Error' ? 'error' : 'warning',
                code: m[2],
                file: path.resolve(this.dir, m[3]),
                line: parseInt(m[4], 10),
                column: parseInt(m[5], 10),
                message: m[6],
            });
        }
        return out;
    }

    /** Kill the compiler. Resolves once its process has exited. */
    private killCompiler(sync = false): Promise<void> {
        const running = this.compiler;
        if (!running)
            return Promise.resolve();
        running.cancelled = true;
        const gone = new Promise<void>(resolve => running.child.once('close', () => resolve()));
        killTree(running.child.pid, sync);
        return gone;
    }

    private cancel(sync = false): void {
        clearTimeout(this.timer);
        this.codeDirty = false;
        this.again = false;
        this.compileGen++;
        void this.killCompiler(sync);
    }

    rebooted(): void {
        if (this.state === 'reboot') {
            this.opts.onDiagnostics?.({ problems: [] });
            this.setState('idle');
        }
    }

    dispose(sync = false): void {
        this.disposed = true;
        this.cancel(sync);
        removeFile(this.wrapper);
    }
}

/** Hot reload over a session's debugger connection. Disposed when the session ends. */
export function forSession(session: OdSession, opts: HotReloadOptions): HotReload {
    const hr = new HotReload({
        ...opts,
        onResult: r => {
            if (r.kind === 'applied')
                session.resendBreakpoints();
            opts.onResult?.(r);
        },
    }, {
        request: (command, args) => session.serverRequest(command, args),
        console: text => session.output(text),
        log: session.log,
        compilerStarted: pid => session.guard.add(pid),
        compilerEnded: pid => session.guard.remove(pid),
    });
    session.on('ready', body => {
        if (body.boot)
            hr.rebooted();
    });
    session.on('ended', sync => hr.dispose(sync));
    return hr;
}
