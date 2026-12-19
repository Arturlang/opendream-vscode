'use strict';
// Processes a session starts, and how they end: by PID with their child trees, never by name.
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const isWin = process.platform === 'win32';

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

/** Kill a process and its children. sync: for deactivate(), where nothing async finishes. */
function killTree(pid, sync) {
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
 * A watchdog outside the editor's process: if the extension host dies (VS Code killed or crashed) it kills the
 * PIDs listed in its file. A normal end of the session stops the watchdog first.
 */
class Guard {
    constructor() {
        this.file = path.join(os.tmpdir(), `opendream-od-guard-${process.pid}-${Date.now()}.txt`);
        this.pids = new Set();
        this.proc = null;
    }

    start() {
        if (!isWin)
            return;
        // Detached: libuv puts attached children in a job that dies with the host. A detached PowerShell has no
        // console and ends at once, so the watchdog is node: VS Code's own executable run as node.
        const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
        this.proc = cp.spawn(process.execPath, [path.join(__dirname, 'guard.js'), String(process.pid), this.file],
            { detached: true, windowsHide: true, stdio: 'ignore', env });
        this.proc.unref();
    }

    add(pid) {
        this.pids.add(pid);
        this.write();
        if (!this.started) {
            this.started = true;
            this.start();
        }
    }

    remove(pid) {
        this.pids.delete(pid);
        this.write();
    }

    write() {
        try { fs.writeFileSync(this.file, [...this.pids].join('\n') + '\n'); } catch { /* temp folder gone */ }
    }

    stop(sync) {
        if (this.proc)
            killTree(this.proc.pid, sync);
        this.proc = null;
        try { fs.unlinkSync(this.file); } catch { /* already gone */ }
    }
}

/** Start a program; output lines go to onLine(text, isErr). */
function start(exe, args, opts, onLine) {
    // prefix: arguments before the program's own (tests run stand-in programs as node <script>)
    const child = cp.spawn(exe, [...(opts.prefix || []), ...args], {
        cwd: opts.cwd,
        env: opts.env || process.env,
        windowsHide: !!opts.hidden,
        // A game window: no console window beside it, and its own window shown as normal
        detached: isWin && !opts.hidden,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const [stream, isErr] of [[child.stdout, false], [child.stderr, true]]) {
        let rest = '';
        stream.setEncoding('utf8');
        stream.on('data', chunk => {
            const lines = (rest + chunk).split(/\r?\n/);
            rest = lines.pop();
            for (const l of lines)
                onLine(l, isErr);
        });
        stream.on('end', () => { if (rest) onLine(rest, isErr); });
    }
    return child;
}

module.exports = { alive, killTree, Guard, start };
