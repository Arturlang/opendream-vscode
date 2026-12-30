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

/** Kill a process from start() and its children. sync is for deactivate(), where nothing async finishes. */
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
        // The whole process group; children can outlive the process that leads it
        try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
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

/** Start a program and hand its output to onLine line by line */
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
