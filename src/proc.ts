// Processes a session starts, and how they end: by PID with their child trees, never by name.
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';

export type Child = cp.ChildProcessByStdio<null, Readable, Readable>;

export interface StartOptions {
    cwd: string;
    /** Start with no window */
    hidden?: boolean;
    /** Arguments before the program's own; the tests run stand-in programs as node <script> */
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

/** Kill a process and its children. sync is for deactivate(), where nothing async finishes. */
export function killTree(pid: number | undefined, sync = false): void {
    if (!pid || !alive(pid))
        return;
    if (isWin) {
        const args = ['/PID', String(pid), '/T', '/F'];
        if (sync)
            cp.spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
        else
            cp.spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' });
    } else {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* not a group leader */ }
        try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
}

/**
 * A watchdog outside the editor's process. If VS Code is killed or crashes, it kills the PIDs listed in its file.
 * A normal end of the session stops the watchdog first.
 */
export class Guard {
    readonly file = path.join(os.tmpdir(), `opendream-od-guard-${process.pid}-${Date.now()}.txt`);
    private readonly pids = new Set<number>();
    private proc: cp.ChildProcess | null = null;
    private started = false;

    private start(): void {
        if (!isWin)
            return;
        // Detached, as libuv puts attached children in a job that dies with the host. VS Code's own executable
        // runs as node here: a detached PowerShell has no console and ends at once.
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

/** Start a program and hand its output to onLine line by line */
export function start(exe: string, args: string[], opts: StartOptions, onLine: (line: string) => void): Child {
    const child = cp.spawn(exe, [...(opts.prefix || []), ...args], {
        cwd: opts.cwd,
        windowsHide: !!opts.hidden,
        // A game window gets no console window beside it, and its own window shows as normal
        detached: isWin && !opts.hidden,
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
