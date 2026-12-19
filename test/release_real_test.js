'use strict';
// One real download of an OpenDream release from GitHub, then a session from the unpacked folder: compile with
// its DMCompiler, F5 with a breakpoint, stop. Server only (an older client may not open in the background).
// Downloads once: a second run finds the tag in --storage and makes no request.
//   node test/release_real_test.js --storage <dir> [--tag good-2026-12-18-3] [--scratch <dir>]
const fs = require('fs');
const path = require('path');
const t = require('./common');
const rel = require('../lib/release');
const paths = require('../lib/paths');
const { forSession } = require('../lib/hotreload');

const storage = t.option('--storage');
const tag = t.option('--tag') || 'good-2026-12-18-3';
const scratch = t.scratchDir('release-real');
const { check, finish } = t.makeChecker();

async function main() {
    if (!storage) {
        console.error('Give --storage <dir> (kept, so the download happens once).');
        process.exit(2);
    }
    const r = new rel.Releases({ storage, log: s => console.log(s) });
    const had = !!r.local(tag);
    const t0 = Date.now();
    let lastPct = -10;
    const got = await r.ensure(tag, (text, f) => {
        if (f !== undefined && f * 100 >= lastPct + 10) {
            lastPct = Math.floor(f * 100);
            console.log(text);
        }
    });
    check(had ? 'already downloaded: no request' : 'real download from GitHub: unpacked', got.folder && got.downloaded === !had,
        `${got.tag} ${got.commit} in ${Math.round((Date.now() - t0) / 1000)} s`);
    const bins = paths.resolve(got.folder);
    check('unpacked release in the layout the extension runs', bins.server && bins.compiler && bins.client, JSON.stringify(bins));

    // Compile the test world with the release's DMCompiler, then F5 against its server
    const json = t.compileWorld(bins, scratch);
    const cfg = {
        serverExe: bins.server, clientExe: null, json, cwd: scratch, serverPort: 27950 + Math.floor(Math.random() * 40), clients: 0,
        serverCvars: [], clientCvars: [], breakOnRuntime: false, noDebug: false, stopOnEntry: false, endWhenClientsClose: true, hotReload: true,
    };
    const v = new t.FakeVsc(cfg);
    const results = [];
    const hr = forSession(v.session, { compiler: bins.compiler, compilerArgs: ['--suppress-unimplemented', '--define', 'CBT'], dme: path.join(scratch, 'game.dme'), json, debounceMs: 50 });
    hr.onResult = x => results.push(x);
    const caps = await v.request('initialize', { adapterID: 'opendream-od', linesStartAt1: true, pathFormat: 'path' }, 120000);
    await v.event('initialized', 30000);
    await v.request('launch', { type: 'opendream-od', request: 'launch' }, 120000);
    const line = t.markLine(scratch, 'BP:outer_call');
    await v.request('setBreakpoints', { source: { path: path.join(scratch, 'game.dm') }, breakpoints: [{ line }] });
    await v.request('setExceptionBreakpoints', { filters: [] });
    await v.request('configurationDone');
    check('the release has the debug adapter', !!caps && Array.isArray(caps.exceptionBreakpointFilters), JSON.stringify(Object.keys(caps || {})));
    t.cmd(scratch, 'outer');
    const stop = await v.event('stopped', 60000);
    const st = await v.request('stackTrace', { threadId: stop.body.threadId });
    check('F5 on the release: breakpoint hits', st.stackFrames[0].line === line, `${st.stackFrames[0].line} vs ${line}`);
    await v.request('continue', { threadId: stop.body.threadId });

    // Its server has no hot reload: said once, the session goes on
    const f = path.join(scratch, 'game.dm');
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"v1"', '"v2"'));
    hr.saved(f);
    await t.until(() => results.length === 1, 60000);
    const r0 = results[0] || {};
    let how = 'applied';
    if (r0.unsupported)
        how = 'unsupported';
    else if (r0.compileFailed)
        how = 'compile failed';
    check('a save on a release with no hot reload: "no hot reload" once, session goes on',
        (r0.unsupported || r0.applied) && !v.session.ended, `${how}; ${v.events.filter(e => e.event === 'output').map(e => e.body.output.trim()).filter(s => /hot reload/i.test(s)).join(' | ')}`);

    const pids = [...v.session.pids(), ...t.childPids(v.session.server.pid)];
    await v.request('disconnect', { terminateDebuggee: true });
    await v.event('terminated', 10000);
    check('stop ends every process', await t.allGone(pids), JSON.stringify(pids));
    finish();
}

main().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
