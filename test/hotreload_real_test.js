'use strict';
// Hot reload against a real OpenDream server and DMCompiler that have the hot reload requests (no stand-ins):
// a save changes what the running world does, breakpoints after a reload, a refused edit and the reboot that
// brings it in, Run Without Debugging. Server only, no client window.
//
//   node test/hotreload_real_test.js --od <OpenDream build> [--scratch <dir>]   (or OPENDREAM_PATH)
const fs = require('fs');
const path = require('path');
const paths = require('../lib/paths');
const { forSession } = require('../lib/hotreload');
const t = require('./common');

const odRoot = t.odRoot();
const root = t.scratchDir('hotreload-real');
const { check, finish } = t.makeChecker();
let port = 27700 + Math.floor(Math.random() * 200);

async function startWorld(bins, dir, noDebug) {
    const json = t.compileWorld(bins, dir);
    const cfg = {
        serverExe: bins.server, clientExe: null, json, cwd: dir, serverPort: port++, clients: 0, serverCvars: [],
        clientCvars: [], breakOnRuntime: false, noDebug, stopOnEntry: false, endWhenClientsClose: true, hotReload: true,
    };
    const v = new t.FakeVsc(cfg);
    const w = { v, dir, results: [], boots: [] };
    w.hr = forSession(v.session, {
        compiler: bins.compiler, compilerArgs: ['--suppress-unimplemented', '--define', 'CBT'],
        dme: path.join(dir, 'game.dme'), json, debounceMs: 50,
    });
    w.hr.onResult = r => w.results.push(r);
    v.session.on('ready', b => w.boots.push(b.boot));
    await v.request('initialize', { adapterID: 'opendream-od', linesStartAt1: true, pathFormat: 'path' }, 120000);
    if (!noDebug)
        await v.event('initialized', 30000);
    await v.request('launch', { type: 'opendream-od', request: 'launch' }, 120000);
    if (!noDebug) {
        await setBp(w, 'BP:outer_call');
        await v.request('setExceptionBreakpoints', { filters: [] });
    }
    await v.request('configurationDone');
    if (!await t.until(() => w.boots.length === 1, 120000))
        throw new Error('the world did not start: ' + v.logLines.slice(-6).join(' | '));
    return w;
}

async function setBp(w, mark) {
    const line = t.markLine(w.dir, mark);
    const body = await w.v.request('setBreakpoints', { source: { path: path.join(w.dir, 'game.dm') }, breakpoints: [{ line }] });
    return { line, body };
}

/** Run a command of the test world and wait for its result line */
async function ask(w, c, ms = 20000) {
    const n = t.readOut(w.dir).length;
    t.cmd(w.dir, c);
    await t.until(() => t.readOut(w.dir).slice(n).some(l => l[0] === 'done' && l[1] === c), ms);
    return t.readOut(w.dir).slice(n).find(l => l[0] === c);
}

function edit(dir, from, to) {
    const f = path.join(dir, 'game.dm');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(from, to));
    return f;
}

async function reload(w, file) {
    const n = w.results.length;
    w.hr.saved(file);
    await t.until(() => w.results.length > n, 60000);
    return w.results[n];
}

async function stopWorld(w) {
    const pids = [...w.v.session.pids(), ...t.childPids(w.v.session.server.pid)];
    await w.v.request('disconnect', { terminateDebuggee: true });
    await w.v.event('terminated', 10000);
    return t.allGone(pids);
}

async function main() {
    const bins = paths.resolve(odRoot);

    // Debugging
    {
        const dir = path.join(root, 'debug');
        fs.mkdirSync(dir, { recursive: true });
        const w = await startWorld(bins, dir, false);
        const v1 = await ask(w, 'value');
        check('world runs the first code', v1 && v1[1] === 'v1', JSON.stringify(v1));

        const r = await reload(w, edit(dir, '"v1"', '"v2"'));
        check('reload applied', r && r.applied, JSON.stringify(r));
        check('reload counts a changed proc', r && r.counts && r.counts.procs >= 1, JSON.stringify(r && r.counts));
        const v2 = await ask(w, 'value');
        check('a save changes what the running world does', v2 && v2[1] === 'v2', JSON.stringify(v2));
        check('no stop of the world for the reload', !w.v.events.some(e => e.event === 'stopped'));
        check('state Hot reload after it', w.hr.state === 'idle', w.hr.state);

        // Lines added above a breakpoint: VS Code moves it and sends it again; it hits on the new line
        const r2 = await reload(w, edit(dir, '/proc/dbg_outer(n)', '/proc/added_above()\n\treturn 1\n\n/proc/dbg_outer(n)'));
        check('reload with procs added above', r2 && r2.applied, JSON.stringify(r2));
        const bp = await setBp(w, 'BP:outer_call');
        t.cmd(dir, 'outer');
        const stop = await w.v.event('stopped', 30000);
        const st = await w.v.request('stackTrace', { threadId: stop.body.threadId });
        check('breakpoint after a reload hits on its new line', st.stackFrames[0].line === bp.line, `${st.stackFrames[0].line} vs ${bp.line}`);
        await w.v.request('continue', { threadId: stop.body.threadId });

        // A compile error: no request
        const before = w.results.length;
        const f = edit(dir, 'return "v2" // HR:value', 'return "v2" +* // HR:value');
        const r3 = await reload(w, f);
        check('compile error: not sent, state failed', r3 && r3.compileFailed && w.hr.state === 'failed', `${w.results.length - before} ${w.hr.state}`);
        edit(dir, 'return "v2" +* // HR:value', 'return "v2" // HR:value');

        // A world setting: refused with "reboot"; the reboot brings it in and the session goes on
        const r4 = await reload(w, edit(dir, 'maxx = 5', 'maxx = 7'));
        const p = r4 && r4.problems && r4.problems[0];
        check('refused edit: not applied, needs reboot, state Reboot needed', r4 && !r4.applied && p && p.needs === 'reboot' && w.hr.state === 'reboot',
            JSON.stringify(r4));
        const m0 = await ask(w, 'maxx');
        check('refused edit: the world keeps the old setting', m0 && m0[1] === '5', JSON.stringify(m0));
        const rb = await w.v.session.serverRequest('reboot', {});
        check('reboot request answered', rb.success, rb.message);
        const back = await t.until(() => w.boots.length === 2 && w.v.session.sock && !w.v.session.replaying, 60000);
        check('reboot keeps the session', back && !w.v.session.ended, `boots ${w.boots}`);
        const m1 = await ask(w, 'maxx');
        const v3 = await ask(w, 'value');
        check('after the reboot: the held change is in', m1 && m1[1] === '7' && v3 && v3[1] === 'v2', JSON.stringify([m1, v3]));
        check('after the reboot: state back to Hot reload', w.hr.state === 'idle', w.hr.state);
        const r5 = await reload(w, edit(dir, '"v2"', '"v3"'));
        const v4 = await ask(w, 'value');
        check('reload after a reboot', r5 && r5.applied && v4 && v4[1] === 'v3', JSON.stringify([r5 && r5.applied, v4]));
        const rc = await w.v.session.serverRequest('reconnectclients', {});
        check('reconnect clients answered', rc.success && rc.body && rc.body.clients === 0, JSON.stringify(rc));
        check('stop ends every process', await stopWorld(w));
    }

    // Run Without Debugging
    {
        const dir = path.join(root, 'nodebug');
        fs.mkdirSync(dir, { recursive: true });
        const w = await startWorld(bins, dir, true);
        const r = await reload(w, edit(dir, '"v1"', '"v2"'));
        const v2 = await ask(w, 'value');
        check('Ctrl+F5: a save changes the running world', r && r.applied && v2 && v2[1] === 'v2', JSON.stringify([r, v2]));
        check('Ctrl+F5: stop ends every process', await stopWorld(w));
    }

    finish();
}

main().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
