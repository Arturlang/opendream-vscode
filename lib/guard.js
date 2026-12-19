'use strict';
// The watchdog of proc.js Guard, run as its own process: node guard.js <host pid> <pid file>.
// When the host process is gone it kills the process trees listed in the file, then deletes the file.
const cp = require('child_process');
const fs = require('fs');

const host = parseInt(process.argv[2], 10);
const file = process.argv[3];

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

const timer = setInterval(() => {
    if (alive(host))
        return;
    clearInterval(timer);
    let pids = [];
    try {
        pids = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => /^\d+$/.test(l));
    } catch {
        process.exit(0);  // the session ended normally and removed it
    }
    for (const pid of pids)
        cp.spawnSync('taskkill', ['/PID', pid, '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    try { fs.unlinkSync(file); } catch { /* gone */ }
    process.exit(0);
}, 1000);
