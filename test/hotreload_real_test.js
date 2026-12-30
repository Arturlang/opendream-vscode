'use strict';
// Hot reload against a real OpenDream server and DMCompiler that have the hot reload requests (no stand-ins):
// a save changes what the running world does, breakpoints after a reload, a refused edit and the reboot that
// brings it in, Run Without Debugging. Server only, no client window.
//
//   node test/hotreload_real_test.js --od <OpenDream build> [--scratch <dir>]   (or OPENDREAM_PATH)
const fs = require('fs');
const path = require('path');
const paths = require('../out/paths');
const { forSession } = require('../out/hotreload');
const t = require('./common');

const odRoot = t.odRoot();
const root = t.scratchDir('hotreload-real');
const { check, finish } = t.makeChecker();
let port = 27700 + Math.floor(Math.random() * 200);
const only = (t.option('--only') || '').split(',').filter(Boolean);
const want = name => !only.length || only.includes(name);

/** extra: {prepare(dir) before the compile, client: true for one client with resource debug logs} */
async function startWorld(bins, dir, noDebug, extra = {}) {
    const json = t.compileWorld(bins, dir, extra.prepare);
    const cfg = {
        serverExe: bins.server, clientExe: extra.client ? bins.client : null, json, cwd: dir, serverPort: port++,
        clients: extra.client ? 1 : 0, serverCvars: [], clientCvars: [], clientArgs: ['--loglevel', 'opendream.res=Debug'],
        breakOnRuntime: false, noDebug, stopOnEntry: false, endWhenClientsClose: false, hotReload: true,
    };
    const v = new t.FakeVsc(cfg);
    const w = { v, dir, results: [], boots: [] };
    w.hr = forSession(v.session, {
        compiler: bins.compiler, compilerArgs: ['--suppress-unimplemented', '--define', 'CBT'],
        dme: path.join(dir, 'game.dme'), json, debounceMs: 50,
        onResult: r => w.results.push(r),
    });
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
    if (want('debug')) {
        const dir = path.join(root, 'debug');
        fs.mkdirSync(dir, { recursive: true });
        const w = await startWorld(bins, dir, false);
        const v1 = await ask(w, 'value');
        check('world runs the first code', v1 && v1[1] === 'v1', JSON.stringify(v1));

        const r = await reload(w, edit(dir, '"v1"', '"v2"'));
        check('reload applied', r && r.kind === 'applied', JSON.stringify(r));
        check('reload counts a changed proc', r && r.counts && r.counts.procs >= 1, JSON.stringify(r && r.counts));
        const v2 = await ask(w, 'value');
        check('a save changes what the running world does', v2 && v2[1] === 'v2', JSON.stringify(v2));
        check('no stop of the world for the reload', !w.v.events.some(e => e.event === 'stopped'));
        check('state Hot reload after it', w.hr.state === 'idle', w.hr.state);

        // Lines added above a breakpoint: VS Code moves it and sends it again; it hits on the new line
        const r2 = await reload(w, edit(dir, '/proc/dbg_outer(n)', '/proc/added_above()\n\treturn 1\n\n/proc/dbg_outer(n)'));
        check('reload with procs added above', r2 && r2.kind === 'applied', JSON.stringify(r2));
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
        check('compile error: not sent, state failed', r3 && r3.kind === 'compileFailed' && w.hr.state === 'failed', `${w.results.length - before} ${w.hr.state}`);
        edit(dir, 'return "v2" +* // HR:value', 'return "v2" // HR:value');

        // A world setting: refused with "reboot"; the reboot brings it in and the session goes on
        const r4 = await reload(w, edit(dir, 'maxx = 5', 'maxx = 7'));
        const p = r4 && r4.problems && r4.problems[0];
        check('refused edit: not applied, needs reboot, state Reboot needed', r4 && r4.kind === 'refused' && p && p.needs === 'reboot' && w.hr.state === 'reboot',
            JSON.stringify(r4));
        const maxxLine = t.markLine(dir, 'maxx = 7');
        check('refused var change: file and line of the declaration (--var-locations)',
            p && p.file && path.resolve(p.file) === path.join(dir, 'game.dm') && p.line === maxxLine, p && `${p.file}:${p.line} want ${maxxLine}`);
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
        check('reload after a reboot', r5 && r5.kind === 'applied' && v4 && v4[1] === 'v3', JSON.stringify([r5 && r5.kind === 'applied', v4]));
        const rc = await w.v.session.serverRequest('reconnectclients', {});
        check('reconnect clients answered', rc.success && rc.body && rc.body.clients === 0, JSON.stringify(rc));
        check('stop ends every process', await stopWorld(w));
    }

    // Run Without Debugging
    if (want('nodebug')) {
        const dir = path.join(root, 'nodebug');
        fs.mkdirSync(dir, { recursive: true });
        const w = await startWorld(bins, dir, true);
        const r = await reload(w, edit(dir, '"v1"', '"v2"'));
        const v2 = await ask(w, 'value');
        check('Ctrl+F5: a save changes the running world', r && r.kind === 'applied' && v2 && v2[1] === 'v2', JSON.stringify([r, v2]));
        check('Ctrl+F5: stop ends every process', await stopWorld(w));
    }

    // Resources with a client: an icon on screen and a played sound, both changed on disk and saved alone; the
    // reload reads them again and the client fetches both again
    const icons = [path.join(odRoot, 'TestGame/icons/hanoi.dmi'), path.join(odRoot, 'TestGame/icons/mob.dmi')];
    if (want('resources') && bins.client && icons.every(f => fs.existsSync(f))) {
        t.clientEnv(root);
        const dir = path.join(root, 'resources');
        fs.mkdirSync(dir, { recursive: true });
        const w = await startWorld(bins, dir, false, {
            client: true,
            prepare: d => {
                fs.copyFileSync(icons[0], path.join(d, 'r.dmi'));
                fs.writeFileSync(path.join(d, 's.wav'), wav(800));
                fs.writeFileSync(path.join(d, 'res.dm'), RES_DM);
                fs.writeFileSync(path.join(d, 'game.dme'), '#include "game.dm"\n#include "res.dm"\n');
            },
        });
        const loggedIn = await t.until(() => t.readOut(dir).some(l => l[0] === 'login'), 60000);
        await ask(w, 'sound');
        // The client has the icon and the sound once it asked for them
        await t.sleep(2000);
        check('resource save: client logged in and heard the sound', loggedIn && t.readOut(dir).some(l => l[0] === 'played'));
        const updates = () => w.v.logLines.filter(l => /^\[client1\].*Resource id \d+ was updated, reloading/.test(l)).length;
        // One file at a time, so each count belongs to that file
        for (const [name, change] of [
            ['icon', () => fs.copyFileSync(icons[1], path.join(dir, 'r.dmi'))],
            ['sound', () => fs.writeFileSync(path.join(dir, 's.wav'), wav(1600))],
        ]) {
            const n = w.results.length;
            const seen = updates();
            change();
            w.hr.saved(path.join(dir, name === 'icon' ? 'r.dmi' : 's.wav'));
            await t.until(() => w.results.length > n, 60000);
            const r = w.results[n];
            check(`${name} saved alone: applied, read again by the server`, r && r.kind === 'applied' && r.counts.resources === 1, JSON.stringify(r && r.counts));
            const fetched = await t.until(() => updates() > seen, 10000);
            check(`${name} saved alone: the client fetches it again`, fetched);
        }
        check('resources: stop ends every process', await stopWorld(w));
        fs.writeFileSync(path.join(dir, 'session_log.txt'), w.v.logLines.join('\n'));
    } else {
        console.log('skip resource case: no client or no TestGame icons in the OpenDream folder');
    }

    finish();
}

const RES_DM = `/obj/res_obj
	icon = 'r.dmi'

/mob/Login()
	..()
	if(!loc)
		loc = locate(1, 1, 1)
	new /obj/res_obj(loc)
	out("login", 1)

/proc/res_sound()
	world << sound('s.wav')
	out("played", 1)
`;

/** A silent 8 kHz mono WAV of n samples */
function wav(n) {
    const b = Buffer.alloc(44 + n);
    b.write('RIFF', 0);
    b.writeUInt32LE(36 + n, 4);
    b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(1, 22);
    b.writeUInt32LE(8000, 24);
    b.writeUInt32LE(8000, 28);
    b.writeUInt16LE(1, 32);
    b.writeUInt16LE(8, 34);
    b.write('data', 36);
    b.writeUInt32LE(n, 40);
    b.fill(128, 44);
    return b;
}

main().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
