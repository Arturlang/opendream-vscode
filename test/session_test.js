'use strict';
// Drives src/session.ts as VS Code would, against real OpenDream binaries, and checks that every process it
// started is gone after each way a session can end. No VS Code needed.
//
//   node test/session_test.js --od <OpenDream build or release folder> [--scratch <dir>] [--no-client]
//   (or OPENDREAM_PATH instead of --od)
//
// The world is test/world, compiled into the scratch dir.
// Clients get their own config file (ROBUST_CONFIG_FILE) and open in the background (ROBUST_WINDOW_BACKGROUND).
const cp = require('child_process');
const path = require('path');
const paths = require('../out/paths');
const t = require('./common');

const odRoot = t.odRoot();
const scratch = t.scratchDir('session');
const withClient = !process.argv.includes('--no-client');
const { check, finish } = t.makeChecker();
const bpLine = mark => t.markLine(scratch, `// BP:${mark}`);

function makeCfg(bins, json, noDebug, port) {
    return {
        serverExe: bins.server, clientExe: bins.client, json, cwd: scratch, serverPort: port,
        clients: withClient ? 1 : 0, serverCvars: [], clientCvars: [], breakOnRuntime: false,
        noDebug, stopOnEntry: false, endWhenClientsClose: true, hotReload: false,
    };
}

async function startDebug(bins, json, port) {
    const v = new t.FakeVsc(makeCfg(bins, json, false, port));
    const caps = await v.request('initialize', { adapterID: 'opendream-od', linesStartAt1: true, pathFormat: 'path' }, 120000);
    await v.event('initialized', 30000);
    await v.request('launch', { type: 'opendream-od', request: 'launch' }, 120000);
    return { v, caps };
}

async function configure(v, lines) {
    await v.request('setBreakpoints', { source: { path: path.join(scratch, 'game.dm') }, breakpoints: lines.map(line => ({ line })) });
    await v.request('setExceptionBreakpoints', { filters: [] });
    await v.request('configurationDone');
}

async function main() {
    const bins = paths.resolve(odRoot);
    t.clientEnv(scratch);
    const json = t.compileWorld(bins, scratch);
    const port = 26700 + Math.floor(Math.random() * 200);

    // 1. Debug: breakpoint, then Stop (disconnect) ends server and client
    {
        const { v, caps } = await startDebug(bins, json, port);
        const filter = (caps.exceptionBreakpointFilters || [])[0];
        check('runtime filter default off', filter && filter.filter === 'runtimes' && filter.default === false);
        await configure(v, [bpLine('outer_call')]);
        if (withClient)
            check('client started after ready', await t.until(() => v.session.clients.length === 1, 60000));
        t.cmd(scratch, 'outer');
        const stop = await v.event('stopped', 30000);
        const st = await v.request('stackTrace', { threadId: stop.body.threadId });
        check('breakpoint hit through the extension adapter', st.stackFrames[0].line === bpLine('outer_call'));
        const pids = v.session.pids();
        const t0 = Date.now();
        await v.request('disconnect', { terminateDebuggee: true });
        check('stop ends every process', await t.allGone(pids), `${pids.length} pids, ${Date.now() - t0} ms`);
        await v.event('terminated', 5000);
    }

    // 2. The server crashes: the session ends and the client goes too
    {
        const { v } = await startDebug(bins, json, port);
        await configure(v, []);
        if (withClient)
            await t.until(() => v.session.clients.length === 1, 60000);
        const pids = v.session.pids();
        cp.spawnSync('taskkill', ['/PID', String(v.session.server.pid), '/F'], { windowsHide: true });
        await v.event('terminated', 10000);
        check('server crash ends the session and its client', await t.allGone(pids));
    }

    // 3. Run without debugging (Ctrl+F5): no adapter, Stop still ends everything
    {
        const v = new t.FakeVsc(makeCfg(bins, json, true, port));
        await v.request('initialize', { adapterID: 'opendream-od' });
        await v.request('launch', {});
        await v.request('configurationDone');
        const up = await t.until(() => v.logLines.some(l => /Server Version .* -> Ready/.test(l)), 120000);
        check('noDebug world starts', up, up ? '' : v.logLines.slice(-8).join(' | '));
        if (withClient)
            check('noDebug client started', await t.until(() => v.session.clients.length === 1, 30000));
        const pids = v.session.pids();
        await v.request('disconnect', {});
        check('noDebug stop ends every process', await t.allGone(pids));
    }

    // 4. Closing the game window ends the session (and the server)
    if (withClient) {
        const { v } = await startDebug(bins, json, port);
        await configure(v, []);
        await t.until(() => v.session.clients.length === 1, 60000);
        const pids = v.session.pids();
        cp.spawnSync('taskkill', ['/PID', String(v.session.clients[0].proc.pid), '/F'], { windowsHide: true });
        await v.event('terminated', 10000);
        check('closing the client ends the session', await t.allGone(pids));
    }

    // 6. world.Reboot(): the session goes on with the new server process, the breakpoints set before still hit,
    // and Stop then ends the host and its new child
    {
        const { v } = await startDebug(bins, json, port);
        await configure(v, [bpLine('outer_call')]);
        if (withClient)
            await t.until(() => v.session.clients.length === 1, 60000);
        const host = v.session.server.pid;
        const first = t.childPids(host);
        t.cmd(scratch, 'reboot');
        const back = await t.until(() => v.session.connects === 2 && v.session.sock && !v.session.replaying, 60000);
        const now = t.childPids(host);
        check('reboot: the debugger connects to the new server', back && !v.session.ended,
            `connects ${v.session.connects}, server children ${JSON.stringify(first)} then ${JSON.stringify(now)}`);
        check('reboot: no second initialized event', !v.events.some(e => e.event === 'initialized'));
        t.cmd(scratch, 'outer');
        const stop = await v.event('stopped', 30000);
        const st = await v.request('stackTrace', { threadId: stop.body.threadId });
        check('reboot: a breakpoint set before the reboot hits', st.stackFrames[0].line === bpLine('outer_call'));
        const pids = [...v.session.pids(), ...now];
        await v.request('disconnect', { terminateDebuggee: true });
        check('reboot: stop ends every process', await t.allGone(pids), JSON.stringify(pids));
        await v.event('terminated', 5000);
    }

    // 5. The extension host dies (VS Code killed): the guard kills the server and client
    {
        const childArgs = [__filename, '--od', odRoot, '--scratch', scratch, '--host-child', String(port)];
        if (!withClient)
            childArgs.push('--no-client');
        const host = cp.spawn(process.execPath, childArgs, { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, detached: true });
        let pids = null;
        let children = null;
        host.stdout.on('data', d => {
            const c = /CHILDREN (.*)/.exec(d.toString());
            if (c)
                children = JSON.parse(c[1]);
            const m = /PIDS (.*)/.exec(d.toString());
            if (m)
                pids = JSON.parse(m[1]);
        });
        await t.until(() => pids, 120000);
        cp.spawnSync('taskkill', ['/PID', String(host.pid), '/F'], { windowsHide: true });  // the host only, not its tree
        check('no console window for the client', children && !children.some(n => /conhost/i.test(n)), JSON.stringify(children));
        check('host killed: guard ends server and client', pids && await t.allGone(pids, 15000), JSON.stringify(pids));
    }

    finish();
}

async function hostChild() {
    const bins = paths.resolve(odRoot);
    t.clientEnv(scratch);
    const port = parseInt(t.option('--host-child'), 10);
    const { v } = await startDebug(bins, path.join(scratch, 'game.json'), port);
    await configure(v, []);
    if (withClient)
        await t.until(() => v.session.clients.length === 1, 60000);
    await t.sleep(1500);  // the guard reads its file at the end; let it write
    // This host has no console, as VS Code's extension host: a client console window would show as a conhost
    // child (the server's conhost has no window: it is started hidden)
    const names = v.session.clients.flatMap(c => t.childNames(c.proc.pid));
    console.log('CHILDREN ' + JSON.stringify(names));
    console.log('PIDS ' + JSON.stringify(v.session.pids()));
    setInterval(() => {}, 1000);
}

if (process.argv.includes('--host-child'))
    hostChild().catch(e => { console.error(e); process.exit(2); });
else
    main().catch(e => { console.error('FAIL', e.message); process.exit(1); });
