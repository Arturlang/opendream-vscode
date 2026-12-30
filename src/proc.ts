// Starts and kills a session's processes
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';

export type Child = cp.ChildProcessByStdio<null, Readable, Readable>;

export interface StartOptions {
    cwd: string;
    hidden?: boolean;
    /** Prepended to args. Tests use it to run node <script> as the program. */
    prefix?: string[];
}

const isWin = process.platform === 'win32';

export function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** Kill a process from start() and its children. sync is for deactivate(), where async work never finishes. */
export function killTree(pid: number | undefined, sync = false): void {
    if (!pid)
        return;
    if (isWin) {
        if (!alive(pid))
            return;
        const args = ['/PID', String(pid), '/T', '/F'];
        if (sync)
            cp.spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
        else
            cp.spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' });
    } else {
        // Kill the whole process group, since children can outlive the group leader
        try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
    }
}

/**
 * A watchdog that runs outside the editor's process. If VS Code is killed or crashes, it kills the PIDs listed
 * in its file. A session that ends normally stops the watchdog first.
 */
export class Guard {
    readonly file = path.join(os.tmpdir(), `opendream-od-guard-${process.pid}-${Date.now()}.txt`);
    private readonly pids = new Set<number>();
    private proc: cp.ChildProcess | null = null;
    private started = false;

    private start(): void {
        // Detached so it outlives the host. VS Code's own executable runs as node here.
        const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
        this.proc = cp.spawn(process.execPath, [path.join(__dirname, 'guard.js'), String(process.pid), this.file],
            { detached: true, windowsHide: true, stdio: 'ignore', env });
        this.proc.unref();
    }

    add(pid: number | undefined): void {
        if (!pid)
            return;
        this.pids.add(pid);
        this.write();
        if (!this.started) {
            this.started = true;
            this.start();
        }
    }

    remove(pid: number | undefined): void {
        if (!pid)
            return;
        this.pids.delete(pid);
        this.write();
    }

    private write(): void {
        try { fs.writeFileSync(this.file, [...this.pids].join('\n') + '\n'); } catch { /* temp folder gone */ }
    }

    stop(sync = false): void {
        killTree(this.proc?.pid, sync);
        this.proc = null;
        try { fs.unlinkSync(this.file); } catch { /* already gone */ }
    }
}

/** Start a program and call onLine for each line of its output */
export function start(exe: string, args: string[], opts: StartOptions, onLine: (line: string) => void): Child {
    const child = cp.spawn(exe, [...(opts.prefix || []), ...args], {
        cwd: opts.cwd,
        windowsHide: !!opts.hidden,
        // On Windows this keeps a console window from opening beside the game window. Elsewhere it gives the
        // program its own process group for killTree().
        detached: !isWin || !opts.hidden,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) {
        let rest = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => {
            const lines = (rest + chunk).split(/\r?\n/);
            rest = lines.pop() || '';
            for (const l of lines)
                onLine(l);
        });
        stream.on('end', () => { if (rest) onLine(rest); });
    }
    return child;
}
