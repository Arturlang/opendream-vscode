'use strict';
// Shared by the headless tests. The OpenDream build comes from --od <folder> or OPENDREAM_PATH; the scratch
// folder from --scratch <folder>, else a new temp folder.
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { OdSession } = require('../out/session');
const { alive } = require('../out/proc');

function option(name) {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

function odRoot() {
    const root = option('--od') || process.env.OPENDREAM_PATH;
    if (!root) {
        console.error('Give the OpenDream build with --od <folder> or OPENDREAM_PATH.');
        process.exit(2);
    }
    return root;
}

function scratchDir(name) {
    const dir = option('--scratch') || fs.mkdtempSync(path.join(os.tmpdir(), `od-vscode-${name}-`));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function until(cond, ms, step = 50) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (cond())
            return true;
        await sleep(step);
    }
    return !!cond();
}

function makeChecker() {
    const results = [];
    const check = (name, ok, detail) => {
        results.push([name, !!ok]);
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' (' + detail + ')' : ''}`);
    };
    const finish = () => {
        const failed = results.filter(r => !r[1]).length;
        console.log(`${results.length - failed}/${results.length} pass`);
        process.exit(failed ? 1 : 0);
    };
    return { check, finish, results };
}

/** Copy test/world into dir and compile it; returns the .json */
function compileWorld(bins, dir, prepare) {
    const src = path.join(__dirname, 'world');
    for (const f of fs.readdirSync(src))
        fs.copyFileSync(path.join(src, f), path.join(dir, f));
    if (prepare)
        prepare(dir);
    const r = cp.spawnSync(bins.compiler, ['--suppress-unimplemented', '--define', 'CBT', 'game.dme'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0)
        throw new Error('compile failed: ' + r.stdout);
    return path.join(dir, 'game.json');
}

function markLine(dir, mark, file = 'game.dm') {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/);
    return lines.findIndex(l => l.includes(mark)) + 1;
}

function cmd(dir, c) {
    fs.writeFileSync(path.join(dir, 'cmd.tmp'), c + '\n');
    fs.renameSync(path.join(dir, 'cmd.tmp'), path.join(dir, 'cmd.txt'));
}

function readOut(dir) {
    try {
        return fs.readFileSync(path.join(dir, 'out.txt'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => l.split('\t'));
    } catch {
        return [];
    }
}

/** Test clients: own config, no focus, no sound (as the OpenDream harness starts them) */
function clientEnv(dir) {
    process.env.ROBUST_CONFIG_FILE = path.join(dir, 'client_config_test.toml');
    process.env.ROBUST_WINDOW_BACKGROUND = '1';
    process.env.ROBUST_CVAR_audio__mastervolume = '0';
}

/** A fake VS Code: sends requests, collects responses and events */
class FakeVsc {
    constructor(cfg, hooks) {
        this.seq = 1;
        this.events = [];
        this.responses = {};
        this.logLines = [];
        this.session = new OdSession(cfg, msg => this.receive(msg), line => this.logLines.push(line), hooks);
    }

    receive(msg) {
        if (msg.type === 'response')
            this.responses[msg.request_seq] = msg;
        else
            this.events.push(msg);
    }

    async request(command, args, ms = 30000) {
        const seq = this.seq++;
        this.session.handle({ seq, type: 'request', command, arguments: args });
        if (!await until(() => this.responses[seq], ms))
            throw new Error(`no response to ${command}`);
        const r = this.responses[seq];
        if (!r.success)
            throw new Error(`${command} failed: ${r.message}`);
        return r.body || {};
    }

    async event(name, ms = 30000) {
        const ok = await until(() => this.events.some(e => e.event === name), ms);
        if (!ok)
            throw new Error(`no ${name} event`);
        const i = this.events.findIndex(e => e.event === name);
        return this.events.splice(i, 1)[0];
    }
}

/** The server's child processes (OpenDreamServer runs the world in a child, new after each world.Reboot()) */
function childPids(pid) {
    const ps = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { $_.ProcessId }`;
    const r = cp.spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
    return (r.stdout || '').split(/\s+/).filter(Boolean).map(Number);
}

/** Names of a process's children (a conhost.exe child is a console window) */
function childNames(pid) {
    const ps = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { $_.Name }`;
    const r = cp.spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
    return (r.stdout || '').split(/\s+/).filter(Boolean);
}

/** Every process with this executable path (the tests' own compilers: by path, never by name alone) */
function pidsOfExe(exe) {
    const ps = `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${exe.replace(/'/g, "''")}' } | ForEach-Object { $_.ProcessId }`;
    const r = cp.spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
    return (r.stdout || '').split(/\s+/).filter(Boolean).map(Number);
}

async function allGone(pids, ms = 10000) {
    return until(() => pids.every(p => !alive(p)), ms, 100);
}

module.exports = {
    option, odRoot, scratchDir, sleep, until, makeChecker, compileWorld, markLine, cmd, readOut, clientEnv,
    FakeVsc, childPids, childNames, pidsOfExe, allGone,
};
