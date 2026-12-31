'use strict';
// Hot reload of src/hotreload.ts with src/session.ts, against stand-in server and compiler programs
// (test/standin_*.js), and the real DMCompiler for compile errors. No VS Code, no game window.
//
//   node test/hotreload_test.js --od <OpenDream build> [--scratch <dir>] [--only 2,5]   (or OPENDREAM_PATH)
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const paths = require('../out/paths');
const { forSession } = require('../out/hotreload');
const { alive } = require('../out/proc');
const t = require('./common');

const odRoot = t.odRoot();
const root = t.scratchDir('hotreload');
const { check, finish } = t.makeChecker();
const SERVER = [path.join(__dirname, 'standin_server.js')];
const COMPILER = [path.join(__dirname, 'standin_compiler.js')];

let portBase = 27100 + Math.floor(Math.random() * 200);
const only = (t.option('--only') || '').split(',').filter(Boolean).map(Number);
const want = n => !only.length || only.includes(n);

/** A game folder of its own for each case */
function caseDir(name, bins) {
    const dir = path.join(root, name);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    if (bins)
        t.compileWorld(bins, dir);
    else
        for (const f of fs.readdirSync(path.join(__dirname, 'world')))
            fs.copyFileSync(path.join(__dirname, 'world', f), path.join(dir, f));
    return dir;
}

function standinLog(dir) {
    try {
        return fs.readFileSync(path.join(dir, 'standin_log.txt'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    } catch {
        return [];
    }
}

function aliveCompilers(dir) {
    let names = [];
    try { names = fs.readdirSync(path.join(dir, 'compilers')); } catch { /* none yet */ }
    return names.map(Number).filter(p => alive(p));
}

/** A session on the fake server with hot reload. opts can have noDebug, realCompiler, bins, incremental and dme. */
async function startWorld(dir, opts = {}) {
    const json = path.join(dir, 'game.json');
    if (!fs.existsSync(json))
        fs.writeFileSync(json, '{}');
    const cfg = {
        serverExe: process.execPath, serverPrefix: SERVER, clientExe: null, json, cwd: dir, serverPort: portBase++,
        clients: 0, serverCvars: [], clientCvars: [], breakOnRuntime: false, noDebug: !!opts.noDebug,
        stopOnEntry: false, endWhenClientsClose: true, hotReload: true,
    };
    const v = new t.FakeVsc(cfg);
    const states = [];
    const diags = [];
    const results = [];
    const compilerExe = opts.realCompiler ? opts.bins.compiler : process.execPath;
    const hr = forSession(v.session, {
        compiler: compilerExe, compilerPrefix: opts.realCompiler ? undefined : COMPILER,
        compilerArgs: ['--suppress-unimplemented', '--define', 'CBT'], incremental: opts.incremental ?? true,
        dme: opts.dme || path.join(dir, 'game.dme'), json,
        debounceMs: 100,
        onState: s => states.push(s),
        onDiagnostics: d => diags.push(d),
        onResult: r => results.push(r),
    });
    await v.request('initialize', { adapterID: 'opendream', linesStartAt1: true, pathFormat: 'path' }, 30000);
    if (!opts.noDebug)
        await v.event('initialized', 30000);
    await v.request('launch', { type: 'opendream', request: 'launch' }, 30000);
    if (!opts.noDebug) {
        await v.request('setBreakpoints', { source: { path: path.join(dir, 'game.dm') }, breakpoints: [{ line: t.markLine(dir, 'BP:outer_call') }] });
        await v.request('setExceptionBreakpoints', { filters: [] });
    }
    await v.request('configurationDone');
    let readyBoots = [];
    v.session.on('ready', b => readyBoots.push(b.boot));
    await t.until(() => v.session.sock && standinLog(dir).some(l => l.command === 'configurationDone'), 30000);
    return { v, hr, states, diags, results, readyBoots, dir };
}

function edit(dir, from, to, file = 'game.dm') {
    const f = path.join(dir, file);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(from, to));
    return f;
}

async function stopWorld(w) {
    const pids = w.v.session.pids();
    await w.v.request('disconnect', { terminateDebuggee: true });
    await w.v.event('terminated', 10000);
    return t.allGone(pids);
}

async function main() {
    const bins = paths.resolve(odRoot);

    // 1. A save compiles into a second json beside the running one, sends "hotreload", logs the counts, and sends
    // the breakpoints again
    if (want(1)) {
        const w = await startWorld(caseDir('applied'));
        const f = edit(w.dir, '"v1"', '"v2"');
        check('save of a .dm is taken', w.hr.saved(f));
        await t.until(() => w.results.length === 1, 20000);
        const reqs = standinLog(w.dir).filter(l => l.command === 'hotreload');
        const json = reqs[0] && reqs[0].arguments.json;
        check('one hotreload request with the second json', reqs.length === 1 && json === path.join(w.dir, 'game.hotreload.json'), json);
        check('second json written beside the running json', json && fs.existsSync(json) && fs.existsSync(path.join(w.dir, 'game.json')));
        check('states: reading, reloading, idle', w.states.join(',') === 'reading,reloading,idle', w.states.join(','));
        const logged = w.v.events.filter(e => e.event === 'output').map(e => e.body.output).join('');
        check('reload logged in the Debug Console with counts', /Reloaded the game \(1 proc changed\)/.test(logged), logged.trim());
        const bps = standinLog(w.dir).filter(l => l.command === 'setBreakpoints');
        check('line breakpoints sent again after the reload', bps.length === 2, `${bps.length} setBreakpoints`);
        check('no pause sent for a reload', !standinLog(w.dir).some(l => l.command === 'pause'));
        check('a save outside the game folder is not taken', !w.hr.saved(path.join(root, 'elsewhere.dm')));
        check('the json itself is not a save to reload', !w.hr.saved(path.join(w.dir, 'game.json')));
        check('stop ends every process', await stopWorld(w));
    }

    // 2. Saves during a compile: the compile is cancelled and a new one starts; never two compilers; one request
    if (want(2)) {
        process.env.STANDIN_COMPILE_MS = '1500';
        const w = await startWorld(caseDir('during'));
        let most = 0;
        const sampler = setInterval(() => { most = Math.max(most, aliveCompilers(w.dir).length); }, 20);
        w.hr.saved(edit(w.dir, '"v1"', '"v2"'));
        await t.until(() => aliveCompilers(w.dir).length === 1, 10000);
        for (const v of ['"v3"', '"v4"', '"v5"']) {
            w.hr.saved(edit(w.dir, /"v\d"/, v));
            await t.sleep(400);
        }
        await t.until(() => w.results.length >= 1 && !w.hr.compiler, 20000);
        await t.sleep(300);
        clearInterval(sampler);
        const started = fs.readdirSync(path.join(w.dir, 'compilers')).length + w.results.length;
        const reqs = standinLog(w.dir).filter(l => l.command === 'hotreload');
        check('save during a compile: at most one compiler at a time', most === 1, `most ${most}, runs ${started}`);
        check('save during a compile: one hotreload request', reqs.length === 1 && w.results.length === 1,
            `${reqs.length} requests, states ${w.states.join(',')}, ${w.v.logLines.slice(-4).join(' | ')}`);
        check('save during a compile: no compiler left', aliveCompilers(w.dir).length === 0);
        check('stop ends every process', await stopWorld(w));
    }

    // 3. Stop during a compile: no compiler, no server left
    if (want(3)) {
        process.env.STANDIN_COMPILE_MS = '5000';
        const w = await startWorld(caseDir('cancel'));
        w.hr.saved(edit(w.dir, '"v1"', '"v2"'));
        await t.until(() => aliveCompilers(w.dir).length === 1, 10000);
        const compilers = aliveCompilers(w.dir);
        const ok = await stopWorld(w);
        check('stop during a compile ends the compiler and the server', ok && await t.allGone(compilers, 5000), JSON.stringify(compilers));
        check('no hotreload request after the stop', !standinLog(w.dir).some(l => l.command === 'hotreload'));
        process.env.STANDIN_COMPILE_MS = '1500';
    }

    // 4. A compile error (real DMCompiler): diagnostics on the line, no request, state failed; the next good save
    // clears them
    if (want(4)) {
        const dir = caseDir('error', bins);
        const w = await startWorld(dir, { realCompiler: true, bins });
        const f = edit(dir, 'return "v1" // HR:value', 'return "v1" +* // HR:value');
        w.hr.saved(f);
        await t.until(() => w.results.length === 1, 60000);
        const d = w.diags.map(x => x.compile).filter(Boolean).pop() || [];
        const err = d.find(x => x.severity === 'error');
        check('compile error: a diagnostic on the line', err && err.file === f && err.line === t.markLine(dir, 'HR:value'),
            err ? `${err.file}:${err.line} ${err.message}` : JSON.stringify(w.results[0]));
        check('compile error: no hotreload request', !standinLog(dir).some(l => l.command === 'hotreload'));
        check('compile error: state failed', w.hr.state === 'failed', w.states.join(','));
        check('compile error: running json untouched, no helper file left',
            !fs.readdirSync(dir).some(n => /\.odhr/.test(n)), fs.readdirSync(dir).join(' '));
        edit(dir, 'return "v1" +* // HR:value', 'return "v2" // HR:value');
        w.hr.saved(f);
        await t.until(() => w.results.length === 2, 60000);
        const last = w.diags.map(x => x.compile).filter(Boolean).pop() || [];
        check('good save after an error: diagnostics cleared, request sent',
            !last.some(x => x.severity === 'error') && standinLog(dir).filter(l => l.command === 'hotreload').length === 1,
            JSON.stringify(last.slice(0, 2)));
        check('real compiler json beside the running one', fs.existsSync(path.join(dir, 'game.hotreload.json'))
            && !fs.readdirSync(dir).some(n => /\.odhr/.test(n)), fs.readdirSync(dir).join(' '));
        check('stop ends every process', await stopWorld(w));
    }

    // 5. Refused edit: problem markers with what is needed, state "Reboot needed"; reboot request keeps the session
    // and the state goes back; then a rebuild-needed answer
    if (want(5)) {
        const dir = caseDir('refused');
        const w = await startWorld(dir);
        const file = path.join(dir, 'game.dm');
        fs.writeFileSync(path.join(dir, 'standin_reply.json'), JSON.stringify({
            applied: false, counts: { procs: 1 }, problems: [{ file, line: 5, message: 'world setting changed', needs: 'reboot' }],
        }));
        w.hr.saved(edit(dir, 'maxx = 5', 'maxx = 6'));
        await t.until(() => w.results.length === 1, 20000);
        const p = (w.diags.map(x => x.problems).filter(Boolean).pop() || [])[0];
        check('refused: a marker with file, line and needs', p && p.file === file && p.line === 5 && p.needs === 'reboot', JSON.stringify(p));
        check('refused: state Reboot needed', w.hr.state === 'reboot', w.states.join(','));
        check('refused: breakpoints not sent again', standinLog(dir).filter(l => l.command === 'setBreakpoints').length === 1);
        const r = await w.v.session.serverRequest('reboot', {});
        check('reboot request answered', r.success, r.message);
        const back = await t.until(() => w.v.session.connects === 2 && w.readyBoots.includes(1) && !w.v.session.ended, 20000);
        check('reboot keeps the session', back, `connects ${w.v.session.connects}, boots ${w.readyBoots}`);
        check('after the reboot: state back to Hot reload, markers cleared', w.hr.state === 'idle'
            && (w.diags[w.diags.length - 1].problems || []).length === 0, w.states.join(','));
        check('after the reboot: setup sent again to the new world', standinLog(dir).filter(l => l.boot === 1 && l.command === 'setBreakpoints').length === 1);
        check('no initialized or stopped event to VS Code from the reboot', !w.v.events.some(e => e.event === 'initialized' || e.event === 'stopped'));
        fs.writeFileSync(path.join(dir, 'standin_reply.json'), JSON.stringify({
            applied: false, counts: {}, problems: [{ file: '', line: 0, message: 'other DMCompiler build', needs: 'rebuild' }],
        }));
        w.hr.saved(edit(dir, 'maxx = 6', 'maxx = 7'));
        await t.until(() => w.results.length === 2, 20000);
        check('rebuild answer: state Rebuild needed', w.hr.state === 'rebuild', w.states.join(','));
        const rc = await w.v.session.serverRequest('reconnectclients', {});
        check('reconnect clients request answered', rc.success && rc.body.clients === 0);
        check('stop ends every process', await stopWorld(w));
    }

    // 6. Run Without Debugging with hot reload: the session drives the adapter itself, VS Code sees no debugger
    if (want(6)) {
        const dir = caseDir('nodebug');
        const w = await startWorld(dir, { noDebug: true });
        check('noDebug: setup sent by the session, no breakpoints', standinLog(dir).map(l => l.command).join(',')
            === 'initialize,launch,setExceptionBreakpoints,configurationDone', standinLog(dir).map(l => l.command).join(','));
        w.hr.saved(edit(dir, '"v1"', '"v2"'));
        await t.until(() => w.results.length === 1, 20000);
        check('noDebug: reload applied', w.results[0] && w.results[0].kind === 'applied');
        const odd = w.v.events.filter(e => !['output', 'initialized'].includes(e.event)).map(e => e.event);
        check('noDebug: VS Code gets no debugger events', odd.length === 0, odd.join(','));
        const ok = await stopWorld(w);
        check('noDebug: stop ends every process', ok);
    }

    // 7. Toggle off: a save does nothing; on again: it reloads
    if (want(7)) {
        const dir = caseDir('toggle');
        const w = await startWorld(dir);
        w.hr.setEnabled(false);
        check('toggle off: state off', w.hr.state === 'off');
        check('toggle off: save not taken', !w.hr.saved(edit(dir, '"v1"', '"v2"')));
        w.hr.setEnabled(true);
        w.hr.saved(path.join(dir, 'game.dm'));
        await t.until(() => w.results.length === 1, 20000);
        check('toggle on: save reloads', standinLog(dir).filter(l => l.command === 'hotreload').length === 1);
        check('stop ends every process', await stopWorld(w));
    }

    // 8. A resource save alone: "hotreload" of the json of the next boot copied, no compile; with code: one
    // "hotreload", no "hotreloadresource"
    if (want(8)) {
        const dir = caseDir('resource');
        const w = await startWorld(dir);
        fs.writeFileSync(path.join(dir, 'game.json'), '{"next boot": 1}');
        const icon = path.join(dir, 'icon.dmi');
        fs.writeFileSync(icon, 'x');
        w.hr.saved(icon);
        await t.until(() => w.results.length === 1, 10000);
        const req = standinLog(dir).find(l => l.command === 'hotreload');
        const sent = req && fs.readFileSync(req.arguments.json, 'utf8');
        check('resource save: hotreload of the next-boot json', req && req.arguments.json === path.join(dir, 'game.hotreload.json')
            && sent === '{"next boot": 1}', sent);
        check('resource save: no compile', !fs.existsSync(path.join(dir, 'compilers')));
        w.hr.saved(icon);
        w.hr.saved(edit(dir, '"v1"', '"v2"'));
        await t.until(() => w.results.length === 2, 10000);
        const cmds = standinLog(dir).map(l => l.command);
        check('resource with code: one compile, one hotreload, no hotreloadresource',
            cmds.filter(c => c === 'hotreload').length === 2 && !cmds.includes('hotreloadresource') && fs.existsSync(path.join(dir, 'compilers')));
        check('stop ends every process', await stopWorld(w));
    }

    // 9. An older DMCompiler: no --var-locations, then no --output (a wrapper .dme); the reload still goes
    if (want(9)) {
        process.env.STANDIN_UNKNOWN = 'var-locations,output';
        process.env.STANDIN_COMPILE_MS = '100';
        const dir = caseDir('oldcompiler');
        const w = await startWorld(dir);
        w.hr.saved(edit(dir, '"v1"', '"v2"'));
        await t.until(() => w.results.length === 1, 20000);
        const req = standinLog(dir).find(l => l.command === 'hotreload');
        const made = req && JSON.parse(fs.readFileSync(req.arguments.json, 'utf8'));
        check('older compiler: reload sent through the wrapper, no var locations',
            made && made.args.includes('game.odhr.dme') && !made.args.includes('--var-locations'), JSON.stringify(made && made.args));
        check('older compiler: no wrapper left', !fs.readdirSync(dir).some(n => /\.odhr/.test(n)), fs.readdirSync(dir).join(' '));
        delete process.env.STANDIN_UNKNOWN;
        w.hr.noOutputOption = false;
        w.hr.noVarLocations = false;
        w.hr.saved(edit(dir, '"v2"', '"v3"'));
        await t.until(() => w.results.length === 2, 20000);
        const last = standinLog(dir).filter(l => l.command === 'hotreload').pop();
        const args = JSON.parse(fs.readFileSync(last.arguments.json, 'utf8')).args;
        check('new compiler: --var-locations and --output', args.includes('--var-locations') && args.includes('--output'), JSON.stringify(args));
        check('stop ends every process', await stopWorld(w));
    }

    // 10. A server without hot reload: said once, hot reload off, the session goes on
    if (want(10)) {
        process.env.STANDIN_COMPILE_MS = '100';
        const dir = caseDir('nohotreload');
        fs.writeFileSync(path.join(dir, 'standin_reply.json'), JSON.stringify({ unknown: true }));
        const w = await startWorld(dir);
        w.hr.saved(edit(dir, '"v1"', '"v2"'));
        await t.until(() => w.results.length === 1, 20000);
        check('no hot reload in the server: state off, result says unsupported', w.hr.state === 'off' && w.results[0].kind === 'unsupported');
        check('no hot reload: not taken as a failure', !w.states.includes('failed'), w.states.join(','));
        check('no hot reload: later saves send nothing', !w.hr.saved(path.join(dir, 'game.dm')));
        w.hr.setEnabled(true);
        check('no hot reload: cannot be turned on', w.hr.state === 'off');
        const said = w.v.events.filter(e => e.event === 'output' && /Hot reload needs OpenDream/.test(e.body.output));
        check('no hot reload: said in the Debug Console', said.length === 2);
        check('no hot reload: the session goes on', !w.v.session.ended && w.v.session.sock);
        check('stop ends every process', await stopWorld(w));
    }

    // 11. The session's exit code: the server's own when it ends by itself, 0 after a stop
    if (want(11)) {
        const exitCode = w => w.v.events.find(e => e.event === 'exited').body.exitCode;
        const crashed = await startWorld(caseDir('crash'));
        const pids = crashed.v.session.pids();
        void crashed.v.session.serverRequest('crash', { code: 3 });
        await crashed.v.event('terminated', 10000);
        check('server exits by itself: the session reports its exit code', exitCode(crashed) === 3, `${exitCode(crashed)}`);
        check('server exits by itself: every process ends', await t.allGone(pids));
        const stopped = await startWorld(caseDir('stopped'));
        await stopWorld(stopped);
        check('stop: exit code 0', exitCode(stopped) === 0, `${exitCode(stopped)}`);
    }

    const compiles = w => w.v.logLines.filter(l => l.startsWith('[hot reload] > '));

    // 12. --incremental: passed by default, one retry with an older DMCompiler, not passed with the setting off
    if (want(12)) {
        process.env.STANDIN_COMPILE_MS = '100';
        const w = await startWorld(caseDir('incremental'));
        w.hr.saved(edit(w.dir, '"v1"', '"v2"'));
        await t.until(() => w.results.length === 1, 20000);
        check('--incremental passed', compiles(w).length === 1 && compiles(w)[0].includes(' --incremental '), compiles(w).join(' | '));
        await stopWorld(w);

        process.env.STANDIN_UNKNOWN = 'incremental';
        const old = await startWorld(caseDir('noincremental'));
        for (const [i, v] of ['"v2"', '"v3"'].entries()) {
            old.hr.saved(edit(old.dir, /"v\d"/, v));
            await t.until(() => old.results.length === i + 1, 20000);
        }
        delete process.env.STANDIN_UNKNOWN;
        check('older compiler: one retry, later compiles without --incremental',
            compiles(old).map(l => l.includes('--incremental')).join() === 'true,false,false', compiles(old).join(' | '));
        check('older compiler: both saves reloaded', old.results.every(r => r.kind === 'applied'));
        const said = old.v.events.filter(e => e.event === 'output' && /doesn't have --incremental/.test(e.body.output));
        check('older compiler: said once in the Debug Console', said.length === 1);
        await stopWorld(old);

        const off = await startWorld(caseDir('incrementaloff'), { incremental: false });
        off.hr.saved(edit(off.dir, '"v1"', '"v2"'));
        await t.until(() => off.results.length === 1, 20000);
        check('setting off: no --incremental', compiles(off).length === 1 && !compiles(off)[0].includes('--incremental'), compiles(off).join(' | '));
        await stopWorld(off);
    }

    // 13. The first save after F5 uses the cache F5 made (real DMCompiler), and the cache is kept after the session
    const help = cp.spawnSync(bins.compiler, ['--help'], { encoding: 'utf8', windowsHide: true }).stdout;
    if (want(13) && !help.includes('--incremental')) {
        console.log('skip compile cache case: this DMCompiler has no --incremental');
    } else if (want(13)) {
        const dir = caseDir('cache');
        fs.writeFileSync(path.join(dir, 'other.dm'), '/obj/other\n\tvar/x = 1\n');
        fs.appendFileSync(path.join(dir, 'game.dme'), '\n#include "other.dm"\n');
        const dme = path.join(dir, 'game.dme');
        const f5 = cp.spawnSync(bins.compiler, ['--suppress-unimplemented', '--define', 'CBT', '--incremental', paths.compilerPath(dme)],
            { cwd: dir, encoding: 'utf8', windowsHide: true });
        const running = fs.readFileSync(path.join(dir, 'game.json'), 'utf8');
        // VS Code gives some paths with a lowercase drive letter
        const w = await startWorld(dir, { realCompiler: true, bins, dme: dme.replace(/^[A-Z]:/, d => d.toLowerCase()) });
        for (const [i, v] of ['"v2"', '"v3"'].entries()) {
            w.hr.saved(edit(dir, /"v\d"/, v));
            await t.until(() => w.results.length === i + 1, 60000);
        }
        const parsed = w.v.logLines.map(l => /Parsed (\d+) of (\d+) files/.exec(l)).filter(Boolean).map(m => m.slice(1).map(Number));
        check('F5 compile fills the cache', f5.status === 0 && fs.existsSync(path.join(dir, 'game.cache')));
        check('first save parses as few files as the next one', parsed.length === 2 && parsed[0][0] === parsed[1][0] && parsed[0][0] < parsed[0][1],
            JSON.stringify(parsed));
        check('running json untouched by the reloads', fs.readFileSync(path.join(dir, 'game.json'), 'utf8') === running);
        check('stop ends every process', await stopWorld(w));
        const left = fs.readdirSync(dir).filter(n => /\.cache$|odhr/.test(n));
        check('one cache kept after the session, no helper file left', left.join() === 'game.cache', left.join(' '));
    }

    finish();
}

main().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
