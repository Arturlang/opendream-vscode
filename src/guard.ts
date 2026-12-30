// The watchdog of Guard in proc.ts, run as its own process: node guard.js <host pid> <pid file>.
// When the host is gone it kills the process trees listed in the file, then deletes the file.
import * as fs from 'fs';
import { alive, killTree } from './proc';

const host = parseInt(process.argv[2], 10);
const file = process.argv[3];

const timer = setInterval(() => {
    if (alive(host))
        return;
    clearInterval(timer);
    let pids: number[];
    try {
        pids = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => /^\d+$/.test(l)).map(Number);
    } catch {
        process.exit(0);  // the session ended normally and removed it
    }
    for (const pid of pids)
        killTree(pid, true);
    try { fs.unlinkSync(file); } catch { /* gone */ }
    process.exit(0);
}, 1000);
