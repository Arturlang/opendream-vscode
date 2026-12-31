'use strict';
// Runs launch configurations through the steps VS Code takes on F5: resolve, fill in the variables, run the
// preLaunchTask, resolve again. Compiles with the real DMCompiler and starts the fake server.
//   node test/launch_test.js --od <OpenDream build> [--scratch <dir>]   (or OPENDREAM_PATH)
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');
const t = require('./common');
const { makeStub } = require('./vscode_stub');

const odRoot = t.odRoot();
const dir = t.scratchDir('launch');
for (const f of fs.readdirSync(path.join(__dirname, 'world')))
    fs.copyFileSync(path.join(__dirname, 'world', f), path.join(dir, f));
fs.copyFileSync(path.join(dir, 'game.dme'), path.join(dir, 'other.dme'));
fs.mkdirSync(path.join(dir, 'sub'));
fs.writeFileSync(path.join(dir, 'sub', 'deep.dme'), '#include "../game.dm"\n');
const conf = {
    path: odRoot, dme: '', compilerArgs: ['--suppress-unimplemented', '--define', 'CBT'], serverPort: 27600 + Math.floor(Math.random() * 200),
    startClient: false, clientCount: 0, serverCvars: [], clientCvars: [], breakOnRuntime: false, endWhenClientsClose: true,
    notifications: { rebuild: true, reconnect: true },
};
const { vscode, rec } = makeStub(dir, conf);
const { check, finish } = t.makeChecker();

// What /tg/station has in its launch.json
const TG = {
    type: 'opendream',
    request: 'launch',
    name: 'Launch OpenDream (requires extension, 64 bit rustg, and an SS14 account)',
    preLaunchTask: 'OpenDream: compile ${command:CurrentDME}',
    json_path: '${workspaceFolder}/${command:CurrentJson}',
};

let compiled = [];
const ended = [];
vscode.tasks.onDidEndTask = () => ({ dispose() {} });
vscode.tasks.onDidEndTaskProcess = f => { ended.push(f); return { dispose() { ended.splice(ended.indexOf(f), 1); } }; };
vscode.tasks.executeTask = async task => {
    const { exe, args, opts } = task.execution;
    const execution = {};
    compiled.push(path.relative(dir, args[args.length - 1]).replace(/\\/g, '/'));
    const r = cp.spawnSync(exe, args, { cwd: opts.cwd, windowsHide: true });
    execution.exitCode = r.status;
    setTimeout(() => { for (const f of [...ended]) f({ execution, exitCode: r.status }); }, 0);
    return execution;
};

async function substitute(config) {
    const { variables } = pkg.contributes.debuggers.find(d => d.type === config.type);
    const out = {};
    for (let [key, value] of Object.entries(config)) {
        if (typeof value === 'string') {
            value = value.replace('${workspaceFolder}', () => dir);
            const m = /\$\{command:(\w+)\}/.exec(value);
            if (m) {
                const got = await rec.commands[variables[m[1]] || m[1]](config);
                if (got === undefined)
                    return undefined;
                value = value.replace(m[0], () => got);
            }
        }
        out[key] = value;
    }
    return out;
}

async function f5(launch) {
    compiled = [];
    rec.messages.length = 0;
    const type = launch.type || 'opendream';
    const provider = rec.providers[type];
    let config = await provider.resolveDebugConfiguration(vscode.workspace.workspaceFolders[0], { ...launch });
    config = config && await substitute(config);
    if (config && config.preLaunchTask) {
        const tasks = Object.values(rec.taskProviders).flatMap(p => p.provideTasks());
        const task = tasks.find(x => `${x.source}: ${x.name}` === config.preLaunchTask);
        if (!task)
            throw new Error(`Could not find the task '${config.preLaunchTask}'.`);
        if ((await vscode.tasks.executeTask(task)).exitCode !== 0)
            return undefined;
    }
    return config && provider.resolveDebugConfigurationWithSubstitutedVariables(vscode.workspace.workspaceFolders[0], config);
}

const clean = () => {
    for (const f of ['game.json', 'other.json', 'sub/deep.json'])
        fs.rmSync(path.join(dir, f), { force: true });
};
const errors = () => rec.messages.filter(m => m.kind === 'error').map(m => m.text).join(' | ');

/** The json the server is told to run, and what the Debug Console says */
async function jsonThatRuns(config) {
    const desc = rec.factories[config.type].createDebugAdapterDescriptor({ id: 's1', configuration: config });
    const said = [];
    desc.adapter.onDidSendMessage(m => said.push(m));
    ['initialize', 'launch'].forEach((command, i) => desc.adapter.handleMessage({ seq: i + 1, type: 'request', command, arguments: {} }));
    const log = path.join(path.dirname(config.json_path || dir + '/x'), 'standin_log.txt');
    await t.until(() => fs.existsSync(log) && /"command":"launch"/.test(fs.readFileSync(log, 'utf8')), 10000);
    const requests = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    desc.adapter.dispose();
    await t.allGone([requests[0].pid]);
    fs.unlinkSync(log);
    return {
        json: requests.find(r => r.command === 'launch').arguments.json_path,
        output: said.filter(m => m.event === 'output').map(m => m.body.output).join(''),
    };
}

async function main() {
    const ext = require('../out/extension.js');
    const { setTestPrograms } = require('../out/config.js');
    ext.activate({ subscriptions: [], globalStorageUri: { fsPath: path.join(dir, 'storage') } });
    setTestPrograms({ server: { exe: process.execPath, prefix: [path.join(__dirname, 'standin_server.js')] } });

    let config = await f5(TG);
    check("tg's configuration compiles once", config && compiled.join() === 'game.dme', compiled.join() || errors());
    const run = await jsonThatRuns(config);
    check("tg's configuration runs the json", path.resolve(run.json) === path.join(dir, 'game.json'), run.json);
    check('Debug Console says what is running', /^Running /.test(run.output), run.output.trim());

    clean();
    conf.dme = 'other.dme';
    config = await f5(TG);
    check('opendreamDebug.dme picks the .dme', config && compiled.join() === 'other.dme' && path.basename(config.json_path) === 'other.json', compiled.join());
    conf.dme = 'sub/deep.dme';
    config = await f5(TG);
    check('a .dme in a subfolder works', config && compiled.join() === 'sub/deep.dme' && fs.existsSync(path.join(dir, 'sub', 'deep.json')), compiled.join());
    conf.dme = '';
    config = await f5({ ...TG, dme: 'other.dme' });
    check('dme in the configuration picks the .dme', config && compiled.join() === 'other.dme' && path.basename(config.json_path) === 'other.json', compiled.join());

    clean();
    config = await f5({ ...TG, type: 'opendream-od' });
    check('the old type runs the same configuration', config && config.type === 'opendream-od' && compiled.join() === 'game.dme', compiled.join());

    // Which launches compile the game
    const launch = { type: 'opendream', request: 'launch', name: 'x' };
    config = await f5({});
    check('no launch.json: compiles', config && compiled.join() === 'game.dme', compiled.join());
    config = await f5({ ...launch, preLaunchTask: 'OpenDream: compile game.dme' });
    check('compile task and no json_path: compiles once', config && compiled.length === 1, compiled.join());
    config = await f5({ ...launch, json_path: 'game.json' });
    check('json_path only: runs the file without compiling', config && !compiled.length, compiled.join());
    config = await f5({ ...launch, json_path: 'game.json', compile: true });
    check('json_path with compile on: compiles', config && compiled.join() === 'game.dme', compiled.join());
    config = await f5({ ...launch, compile: false });
    check('compile off: no compile', config && !compiled.length, compiled.join());

    clean();
    config = await f5({ ...launch, json_path: 'game.json' });
    check('missing json: says so', !config && /There's no game\.json/.test(errors()), errors());

    // A compiled game without its source
    fs.mkdirSync(path.join(dir, 'built'));
    fs.writeFileSync(path.join(dir, 'built', 'game.json'), '{}');
    config = await f5({ ...launch, json_path: '${workspaceFolder}/built/game.json' });
    const bare = await jsonThatRuns(config);
    check('json without a .dme: runs with hot reload off', path.resolve(bare.json) === path.join(dir, 'built', 'game.json')
        && /Hot reload is off/.test(bare.output), bare.output.trim());

    conf.path = '';
    config = await f5(TG);
    check('no OpenDream set: says so before the task runs', !config && !compiled.length && /opendreamDebug\.path/.test(errors()), errors());
    ext.deactivate();
    finish();
}

main().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
