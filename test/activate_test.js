'use strict';
// Loads extension.js with a stub 'vscode' module: activate() registers everything package.json promises,
// F5 with no launch.json resolves, and the task provider gives a compile task with the DMCompiler matcher.
//   node test/activate_test.js --od <OpenDream folder> [--game <folder with a .dme>]   (or OPENDREAM_PATH)
const path = require('path');
const pkg = require('../package.json');
const { compilerPath } = require('../out/paths');
const t = require('./common');
const { makeStub } = require('./vscode_stub');

const odRoot = t.odRoot();
const gameDir = t.option('--game') || path.join(__dirname, 'world');
const conf = {
    path: odRoot, dme: '', compilerArgs: ['--suppress-unimplemented', '--define', 'CBT'], incrementalCompile: true, serverPort: 25566,
    startClient: true, clientCount: 1, serverCvars: [], clientCvars: [], breakOnRuntime: false, endWhenClientsClose: true,
    notifications: { rebuild: true, reconnect: true },
};
const { rec } = makeStub(gameDir, conf);
const { check, finish } = t.makeChecker();

async function main() {
    const ext = require('../out/extension.js');
    ext.activate({ subscriptions: [], globalStorageUri: { fsPath: path.join(require('os').tmpdir(), 'od-vscode-test-storage') } });
    const variables = pkg.contributes.debuggers.flatMap(d => Object.values(d.variables));
    const wanted = [...new Set([...pkg.contributes.commands.map(c => c.command), ...variables])].sort();
    const got = Object.keys(rec.commands).sort();
    check('commands of package.json registered', JSON.stringify(got) === JSON.stringify(wanted), got.join(','));
    check('debug type registered', rec.debugTypes.includes('opendream') && !!rec.factory);
    check('old type still registered, but not offered', !!rec.factories['opendream-od'] && rec.debugTypes.filter(x => x === 'opendream-od').length === 1
        && !(await rec.taskProviders['opendream-od'].provideTasks()).length);
    const [current, old] = pkg.contributes.debuggers;
    check('old type takes the same launch options and is hidden', old.type === 'opendream-od' && old.hiddenWhen === 'true' && !old.languages
        && !old.configurationSnippets && JSON.stringify(old.configurationAttributes) === JSON.stringify(current.configurationAttributes));
    const oldTask = await rec.taskProviders['opendream-od'].resolveTask({ definition: { type: 'opendream-od', action: 'compile' }, name: 'Compile (OpenDream)' });
    check('compile task of the old type resolves', oldTask && oldTask.definition.type === 'opendream-od' && oldTask.execution.args.includes(compilerPath(path.join(gameDir, 'game.dme'))));
    const cfg = await rec.provider.resolveDebugConfiguration(undefined, {});
    check('F5 with no launch.json resolves', cfg.type === 'opendream' && cfg.request === 'launch' && cfg.__folder === gameDir);
    const tasks = await rec.tasks.provideTasks();
    const compile = tasks.find(x => x.definition.action === 'compile');
    const labels = tasks.map(x => `${x.source}: ${x.name}`);
    check('compile task label', labels.includes('OpenDream: compile game.dme'), labels.join(', '));
    check('compile task', compile && compile.matcher === '$opendream-dmcompiler' && compile.execution.exe.endsWith('DMCompiler.exe')
        && compile.execution.args.slice(0, 3).join(' ') === '--suppress-unimplemented --define CBT', compile && compile.execution.args.join(' '));
    const engine = tasks.find(x => x.definition.action === 'build-engine');
    check('engine build task without node reuse', !engine || (engine.execution.opts.env.MSBUILDDISABLENODEREUSE === '1'
        && engine.execution.args.includes('-p:UseSharedCompilation=false')));
    check('hot reload launch option, default on', pkg.contributes.debuggers[0].configurationAttributes.launch.properties.hotReload.default === true);
    check('a save handler and a resource watcher', rec.saveHandlers.length === 1 && rec.watchers.length === 1 && /dmi/.test(rec.watchers[0].glob));
    const desc = rec.factory.createDebugAdapterDescriptor({ id: 's1', configuration: cfg });
    check('inline adapter made', desc.adapter && typeof desc.adapter.handleMessage === 'function');
    const status = rec.items.find(i => i.shown && /Hot reload/.test(i.text));
    check('status bar shows Hot reload for the new world', !!status, rec.items.map(i => i.text).join(' | '));
    desc.adapter.dispose();
    check('status bar item hidden when the world ends', status && !status.shown);
    ext.deactivate();

    // The official extension is installed too and was activated first
    const activateAgain = () => ext.activate({ subscriptions: [], globalStorageUri: { fsPath: path.join(require('os').tmpdir(), 'od-vscode-test-storage') } });
    check('no warning without the official extension', !rec.messages.length);
    const theirs = {};
    rec.extensions.push('ss13.opendream');
    rec.factories = { opendream: theirs };
    rec.commands = {};
    rec.debugTypes.length = 0;
    activateAgain();
    check('official extension has the debugger: ours skips that type', rec.factories.opendream === theirs && !!rec.factories['opendream-od']
        && !!rec.commands['opendreamDebug.compile']);
    check('official extension installed: warning shown', rec.messages.length === 1 && rec.messages[0].kind === 'warning', rec.messages.map(m => m.text).join());
    ext.deactivate();
    finish();
}

main().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
