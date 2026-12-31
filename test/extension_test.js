'use strict';
// extension.js with a stub 'vscode' module and the stand-in server and compiler (test/standin_*.js): what the
// user sees of hot reload. Status bar states, Problems markers, notifications and their actions, commands.
//   node test/extension_test.js --od <OpenDream build> [--scratch <dir>]   (or OPENDREAM_PATH)
const fs = require('fs');
const path = require('path');
const t = require('./common');
const { makeStub } = require('./vscode_stub');

const odRoot = t.odRoot();
const dir = t.scratchDir('extension');
for (const f of fs.readdirSync(path.join(__dirname, 'world')))
    fs.copyFileSync(path.join(__dirname, 'world', f), path.join(dir, f));
fs.writeFileSync(path.join(dir, 'game.json'), '{}');
const conf = {
    path: odRoot, dme: '', compilerArgs: ['--suppress-unimplemented'], incrementalCompile: true, serverPort: 27400 + Math.floor(Math.random() * 200),
    startClient: false, clientCount: 0, serverCvars: [], clientCvars: [], breakOnRuntime: false, endWhenClientsClose: true,
    notifications: { rebuild: true, reconnect: true },
};
const { vscode, rec } = makeStub(dir, conf);
const { check, finish } = t.makeChecker();
process.env.STANDIN_COMPILE_MS = '200';

const log = () => {
    try {
        return fs.readFileSync(path.join(dir, 'standin_log.txt'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    } catch {
        return [];
    }
};
const reply = r => fs.writeFileSync(path.join(dir, 'standin_reply.json'), JSON.stringify(r));
const gameDm = path.join(dir, 'game.dm');
const save = file => { for (const h of rec.saveHandlers) h({ uri: { fsPath: file } }); };
const statusItem = () => rec.items.find(i => i.command === 'opendreamDebug.showWorldActions');
const status = () => (statusItem() || {}).text || '';
const diagsOf = file => rec.diagnostics.get(file) || [];

async function main() {
    const ext = require('../out/extension.js');
    const { setTestPrograms } = require('../out/config.js');
    ext.activate({ subscriptions: [], globalStorageUri: { fsPath: path.join(require('os').tmpdir(), 'od-vscode-test-storage') } });
    const config = await rec.provider.resolveDebugConfiguration(undefined, {});
    config.clients = 0;
    setTestPrograms({
        server: { exe: process.execPath, prefix: [path.join(__dirname, 'standin_server.js')] },
        compiler: { exe: process.execPath, prefix: [path.join(__dirname, 'standin_compiler.js')] },
    });
    const session = { id: 's1', configuration: config, workspaceFolder: vscode.workspace.workspaceFolders[0] };
    vscode.debug.activeDebugSession = session;
    const desc = rec.factory.createDebugAdapterDescriptor(session);
    const fromAdapter = [];
    desc.adapter.onDidSendMessage(m => fromAdapter.push(m));
    let seq = 1;
    const request = async (command, args) => {
        const s = seq++;
        desc.adapter.handleMessage({ seq: s, type: 'request', command, arguments: args });
        await t.until(() => fromAdapter.some(m => m.type === 'response' && m.request_seq === s), 20000);
    };
    await request('initialize', { adapterID: 'opendream' });
    await request('launch', {});
    await request('setBreakpoints', { source: { path: gameDm }, breakpoints: [{ line: 3 }] });
    await request('configurationDone', {});
    check('status bar: Hot reload on once the world runs', /\$\(flame\) Hot reload on$/.test(status()), status());

    // A compile error: marker on its line, "Hot reload failed", no notification, no request
    fs.appendFileSync(gameDm, '\n#test_error\n');
    const errLine = t.markLine(dir, '#test_error');
    save(gameDm);
    await t.until(() => /failed/.test(status()), 10000);
    const d = diagsOf(gameDm)[0];
    check('compile error: Problems marker on the line', d && d.range.start.line === errLine - 1 && d.severity === vscode.DiagnosticSeverity.Error,
        d && `${d.range.start.line + 1} ${d.message}`);
    check('compile error: status Hot reload failed', /Hot reload failed/.test(status()), status());
    check('compile error: no notification, no request', rec.messages.length === 0 && !log().some(l => l.command === 'hotreload'));

    // A refused edit: markers with what is needed, notification with Reboot; Reboot keeps the session
    fs.writeFileSync(gameDm, fs.readFileSync(gameDm, 'utf8').replace('#test_error', '// fixed'));
    reply({ applied: false, counts: {}, problems: [{ file: gameDm, line: 5, message: 'world setting changed', needs: 'reboot' }] });
    rec.answers.push('Reboot');
    save(gameDm);
    await t.until(() => /Reboot needed/.test(status()), 10000);
    const p = diagsOf(gameDm).find(x => /needs a reboot/.test(x.message));
    check('refused: marker says a reboot is needed', p && p.range.start.line === 4 && !diagsOf(gameDm).some(x => x.severity === 0), p && p.message);
    check('refused: status Reboot needed', /\$\(warning\) Reboot needed/.test(status()), status());
    const m = rec.messages.find(x => x.kind === 'warning');
    check('refused: notification offers Reboot and Restart', m && m.actions.join(',') === 'Reboot,Restart,Show problems', m && m.text);
    await t.until(() => log().some(l => l.command === 'configurationDone' && l.boot === 1) && !/Reboot needed/.test(status()), 10000);
    check('Reboot from the notification: world reboots, session goes on, status back',
        log().some(l => l.command === 'reboot') && /\$\(flame\) Hot reload on$/.test(status()) && !diagsOf(gameDm).length, status());
    check('no preLaunchTask or restart for Reboot', rec.started.length === 0 && rec.stopped.length === 0);

    // Skin or client script changed: Reconnect Clients offered and sent
    reply({ applied: true, counts: { interface: 1 }, problems: [] });
    rec.answers.push('Reconnect clients');
    save(path.join(dir, 'game.dm'));
    await t.until(() => log().some(l => l.command === 'reconnectclients'), 10000);
    const info = rec.messages.find(x => x.kind === 'info' && /skin/.test(x.text));
    check('interface change: Reconnect Clients offered and sent', info && log().some(l => l.command === 'reconnectclients'));

    const made = JSON.parse(fs.readFileSync(path.join(dir, 'game.hotreload.json'), 'utf8'));
    check('hot reload compiles with --incremental', made.args.includes('--incremental'), made.args.join(' '));

    // Notifications off: a refused edit shows only markers and the status
    conf.notifications = { rebuild: false, reconnect: true };
    reply({ applied: false, counts: {}, problems: [{ file: '', line: 0, message: 'other build', needs: 'rebuild' }] });
    const before = rec.messages.length;
    save(gameDm);
    await t.until(() => /Rebuild needed/.test(status()), 10000);
    await t.sleep(100);
    check('notifications off: no message, status Rebuild needed', rec.messages.length === before && /Rebuild needed/.test(status()), status());
    check('problem with no file: marker on the .dme', diagsOf(path.join(dir, 'game.dme')).some(x => /rebuild/.test(x.message)));

    // Commands: Reboot World, Reconnect Clients, Toggle Hot Reload, Show World Actions -> Restart
    const reboots = log().filter(l => l.command === 'reboot').length;
    await rec.commands['opendreamDebug.rebootWorld']();
    check('Reboot World command sends reboot', log().filter(l => l.command === 'reboot').length === reboots + 1);
    await t.until(() => log().some(l => l.command === 'configurationDone' && l.boot === 2), 10000);
    await rec.commands['opendreamDebug.toggleHotReload']();
    check('Toggle Hot Reload: off', /Hot reload off/.test(status()), status());
    const reloads = log().filter(l => l.command === 'hotreload').length;
    save(gameDm);
    await t.sleep(600);
    check('Toggle Hot Reload: a save does nothing', log().filter(l => l.command === 'hotreload').length === reloads);
    rec.answers.push('restart');
    await rec.commands['opendreamDebug.showWorldActions']();
    const pick = rec.messages.find(x => x.kind === 'pick');
    check('world actions menu', pick && ['Reboot world', 'Restart', 'Reconnect clients', 'Turn hot reload on', 'Stop'].every(s => pick.items.some(i => i.startsWith(s))),
        pick && pick.items.join(' | '));
    check('Restart: stop and start the same configuration', rec.stopped[0] === session && rec.started[0] && rec.started[0].config.__folder === dir);

    const serverPids = [...new Set(log().map(l => l.pid))];
    desc.adapter.dispose();
    check('world ended: status hidden, markers cleared', !statusItem().shown && rec.diagnostics.size === 0);
    check('world ended: server process gone', await t.allGone(serverPids), JSON.stringify(serverPids));

    // VS Code closes during a compile: compiler and server killed in deactivate()
    process.env.STANDIN_COMPILE_MS = '8000';
    fs.rmSync(path.join(dir, 'compilers'), { recursive: true, force: true });
    const s2 = { id: 's2', configuration: Object.assign({}, config), workspaceFolder: session.workspaceFolder };
    vscode.debug.activeDebugSession = s2;
    const d2 = rec.factory.createDebugAdapterDescriptor(s2);
    d2.adapter.onDidSendMessage(m2 => fromAdapter.push(m2));
    desc.adapter = d2.adapter;
    await request('initialize', { adapterID: 'opendream' });
    await request('launch', {});
    await request('configurationDone', {});
    save(gameDm);
    await t.until(() => fs.existsSync(path.join(dir, 'compilers')) && fs.readdirSync(path.join(dir, 'compilers')).length === 1, 10000);
    const compiler = fs.readdirSync(path.join(dir, 'compilers')).map(Number);
    const server2 = [...new Set(log().map(l => l.pid))].filter(x => !serverPids.includes(x));
    ext.deactivate();
    check('VS Code closes during a compile: compiler and server gone', await t.allGone([...compiler, ...server2], 3000),
        JSON.stringify([...compiler, ...server2]));

    // A launch.json can't choose the programs that run
    setTestPrograms({});
    const fake = path.join(dir, 'fake');
    fs.mkdirSync(path.join(fake, 'server'), { recursive: true });
    fs.writeFileSync(path.join(fake, 'server', 'OpenDreamServer.exe'), '');
    const marker = path.join(fake, 'ran.txt');
    const script = path.join(fake, 'marker.js');
    fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`);
    conf.path = fake;
    const sly = await rec.provider.resolveDebugConfiguration(undefined, {
        type: 'opendream', request: 'launch', __serverExe: process.execPath, __serverPrefix: [script],
        __compilerExe: process.execPath, __compilerPrefix: [script], __odRoot: odRoot, __odRelease: { tag: 'x' },
    });
    const s3 = { id: 's3', configuration: sly, workspaceFolder: session.workspaceFolder };
    const d3 = rec.factory.createDebugAdapterDescriptor(s3);
    const said = [];
    d3.adapter.onDidSendMessage(x => said.push(x));
    d3.adapter.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
    await t.until(() => said.some(x => x.event === 'terminated'), 5000);
    check('launch.json cannot set the programs to run', !fs.existsSync(marker) && !sly.__odRoot && !sly.__odRelease);
    check('a server that cannot start ends the session and says so', said.some(x => x.event === 'output' && /start the server/.test(x.body.output)),
        said.filter(x => x.event === 'output').map(x => x.body.output.trim()).join(' | '));
    d3.adapter.dispose();
    finish();
}

main().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
