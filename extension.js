'use strict';
// OpenDream Launch and Debug: build, launch and debug only. Language features stay with the DreamMaker
// Language Client; this extension uses its own debug type (opendream-od), settings and commands.
const vscode = require('vscode');
const path = require('path');
const paths = require('./lib/paths');
const { OdSession } = require('./lib/session');
const { forSession, STATES, RESOURCE } = require('./lib/hotreload');
const { Releases, CancelToken } = require('./lib/release');

const TYPE = 'opendream-od';
const sessions = new Set();
let output;

function settings() {
    return vscode.workspace.getConfiguration('opendreamDebug');
}

function folderOf(config) {
    const folders = vscode.workspace.workspaceFolders || [];
    return (config && config.__folder) || (folders[0] && folders[0].uri.fsPath);
}

let releases;  // Releases in the extension's global storage

function versionOf(config) {
    return ((config && config.version) || settings().get('version') || '').trim();
}

function releasesFor() {
    const repo = (settings().get('releaseRepository') || 'Arturlang/OpenDream').trim();
    if (releases.repo !== repo)
        releases = new Releases({ storage: releases.storage, repo, log: releases.log });
    return releases;
}

/** The programs: a downloaded release when a version is set, else opendreamDebug.path / openDreamPath */
function binaries(config) {
    if (config && config.__odRoot)
        return paths.resolve(config.__odRoot);
    const version = versionOf(config);
    if (version) {
        const r = releasesFor();
        const tag = r.localTag(version);
        if (!tag)
            throw new Error(`OpenDream ${version} is not downloaded yet: start a session or run "OpenDream: Download Release".`);
        return paths.resolve(r.folder(tag));
    }
    return paths.resolve((config && config.openDreamPath) || settings().get('path'));
}

/** Download a version with a progress notification that can be cancelled; resolves {tag, commit, folder} */
function ensureRelease(version) {
    const r = releasesFor();
    const why = r.unsupported();
    if (why)
        return Promise.reject(new Error(why));
    const tag = version === 'latest' ? null : version;
    if (tag && r.local(tag))
        return Promise.resolve(r.local(tag));
    return vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title: 'OpenDream', cancellable: true,
    }, async (progress, cancel) => {
        const token = new CancelToken();
        cancel.onCancellationRequested(() => token.cancel());
        let last = 0;
        return r.ensure(version, (message, fraction) => {
            const step = fraction === undefined ? undefined : Math.max(0, fraction * 100 - last);
            if (fraction !== undefined)
                last = fraction * 100;
            progress.report({ message, increment: step });
        }, token);
    });
}

function releaseError(e) {
    const text = e.cancelled ? 'the download was cancelled; nothing was kept.' : `the download failed: ${e.message}`;
    vscode.window.showErrorMessage(`OpenDream: ${text}`);
}

function dmeOf(folder, config) {
    return paths.findDme(folder, (config && config.dme) || settings().get('dme'));
}

function compileTask(folder, dme, bins) {
    const args = [...settings().get('compilerArgs'), dme];
    const task = new vscode.Task({ type: TYPE, action: 'compile', dme: path.relative(folder, dme) },
        vscode.TaskScope.Workspace, 'compile', TYPE,
        new vscode.ProcessExecution(bins.compiler, args, { cwd: path.dirname(dme) }), '$opendream-dmcompiler');
    task.group = vscode.TaskGroup.Build;
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, clear: true };
    return task;
}

function buildEngineTask(bins) {
    // No reused MSBuild nodes or compiler servers stay behind after the build
    const env = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1' };
    const args = ['build', 'OpenDream.slnx', '-c', 'Release', '-p:UseSharedCompilation=false', '-p:NuGetAudit=false', '-v', 'q'];
    const task = new vscode.Task({ type: TYPE, action: 'build-engine' }, vscode.TaskScope.Workspace, 'build OpenDream', TYPE,
        new vscode.ProcessExecution('dotnet', args, { cwd: bins.source, env }), '$msCompile');
    task.group = vscode.TaskGroup.Build;
    return task;
}

/** Run a task and wait for its exit code */
async function runTask(task) {
    const execution = await vscode.tasks.executeTask(task);
    return new Promise(resolve => {
        const done = vscode.tasks.onDidEndTaskProcess(e => {
            if (e.execution === execution) {
                done.dispose();
                ended.dispose();
                resolve(e.exitCode);
            }
        });
        // A task the user terminates may end with no process exit code
        const ended = vscode.tasks.onDidEndTask(e => {
            if (e.execution === execution) {
                setTimeout(() => { done.dispose(); ended.dispose(); resolve(undefined); }, 500);
            }
        });
    });
}

async function compile(folder, config) {
    const bins = binaries(config);
    if (!bins.compiler)
        throw new Error('DMCompiler was not found next to the server.');
    const dme = dmeOf(folder, config);
    const code = await runTask(compileTask(folder, dme, bins));
    return code === 0;
}

class ConfigProvider {
    provideDebugConfigurations() {
        return [{ type: TYPE, request: 'launch', name: 'OpenDream: compile and run' }];
    }

    resolveDebugConfiguration(folder, config) {
        // F5 with no launch.json
        if (!config.type && !config.request) {
            config.type = TYPE;
            config.request = 'launch';
            config.name = 'OpenDream: compile and run';
        }
        config.__folder = (folder && folder.uri.fsPath) || folderOf(config);
        return config;
    }

    async resolveDebugConfigurationWithSubstitutedVariables(folder, config) {
        const dir = config.__folder;
        const version = versionOf(config);
        if (version) {
            try {
                const rel = await ensureRelease(version);
                config.__odRoot = rel.folder;
                config.__odRelease = { tag: rel.tag, commit: rel.commit };
            } catch (e) {
                releaseError(e);
                return undefined;
            }
        }
        try {
            binaries(config);
            dmeOf(dir, config);
        } catch (e) {
            vscode.window.showErrorMessage(`OpenDream: ${e.message}`);
            return undefined;
        }
        if (config.compile !== false) {
            const ok = await compile(dir, config);
            if (!ok) {
                vscode.window.showErrorMessage('OpenDream: compile failed; see the Problems panel.');
                return undefined;
            }
        }
        return config;
    }
}

class AdapterFactory {
    createDebugAdapterDescriptor(session) {
        const config = session.configuration;
        const s = settings();
        const bins = binaries(config);
        const dme = dmeOf(config.__folder, config);
        const startClient = s.get('startClient');
        const clientCount = config.clients !== undefined ? config.clients : s.get('clientCount');
        const cfg = {
            serverExe: bins.server,
            clientExe: bins.client,
            json: paths.jsonOf(dme),
            cwd: path.dirname(dme),
            serverPort: s.get('serverPort'),
            clients: startClient ? clientCount : 0,
            serverCvars: [...s.get('serverCvars'), ...(config.serverCvars || [])],
            clientCvars: [...s.get('clientCvars'), ...(config.clientCvars || [])],
            breakOnRuntime: s.get('breakOnRuntime'),
            endWhenClientsClose: s.get('endWhenClientsClose'),
            noDebug: !!config.noDebug,
            stopOnEntry: !!config.stopOnEntry,
            hotReload: config.hotReload !== false,
            // Stand-in programs of the tests (test/extension_test.js)
            serverPrefix: config.__serverPrefix,
        };
        if (config.__serverExe)
            cfg.serverExe = config.__serverExe;
        const emitter = new vscode.EventEmitter();
        const od = new OdSession(cfg, msg => emitter.fire(msg), line => output.appendLine(line));
        sessions.add(od);
        worlds.add(session, od, { bins, dme, config });
        const rel = config.__odRelease;
        if (rel)
            od.output(`OpenDream ${rel.tag} (build ${rel.commit}), downloaded release.`, 'console');
        else
            od.output(`OpenDream server ${bins.server}.`, 'console');
        const adapter = {
            onDidSendMessage: emitter.event,
            handleMessage: msg => od.handle(msg),
            dispose: () => {
                od.dispose();
                sessions.delete(od);
                emitter.dispose();
            },
        };
        return new vscode.DebugAdapterInlineImplementation(adapter);
    }
}

const STATE_ICONS = {
    reading: '$(sync~spin)', idle: '$(flame)', reloading: '$(sync~spin)', reboot: '$(warning)',
    rebuild: '$(error)', failed: '$(error)', off: '$(circle-slash)',
};

/** Running worlds of this window: hot reload, its status bar item, Problems markers and world actions */
class Worlds {
    constructor() {
        this.list = [];  // {session, od, hr, config, folder, compile, problems}
    }

    init(context) {
        this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -1);
        this.item.command = 'opendreamDebug.showWorldActions';
        this.diagnostics = vscode.languages.createDiagnosticCollection('opendream-hotreload');
        context.subscriptions.push(this.item, this.diagnostics);
        context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(doc => this.saved(doc.uri.fsPath)));
        const watcher = vscode.workspace.createFileSystemWatcher(`**/*.{${[...RESOURCE].map(e => e.slice(1)).join(',')}}`);
        watcher.onDidChange(uri => this.saved(uri.fsPath));
        watcher.onDidCreate(uri => this.saved(uri.fsPath));
        context.subscriptions.push(watcher);
        if (vscode.debug.onDidChangeActiveDebugSession)
            context.subscriptions.push(vscode.debug.onDidChangeActiveDebugSession(() => this.render()));
    }

    add(session, od, info) {
        const w = { session, od, hr: null, config: info.config, bins: info.bins, dme: info.dme, compile: [], problems: [] };
        this.list.push(w);
        if (od.cfg.hotReload)
            this.startHotReload(w);
        od.on('ended', () => {
            this.list = this.list.filter(x => x !== w);
            this.renderDiagnostics();
            this.render();
        });
        od.on('rebooting', () => od.output('The world is rebooting.', 'console'));
        this.render();
        return w;
    }

    startHotReload(w) {
        if (!w.bins.compiler) {
            w.od.output('Hot reload is off: DMCompiler was not found next to the server.', 'important');
            return;
        }
        const hr = forSession(w.od, {
            compiler: w.config.__compilerExe || w.bins.compiler,
            compilerPrefix: w.config.__compilerPrefix,
            compilerArgs: settings().get('compilerArgs'),
            dme: w.dme,
            json: w.od.cfg.json,
            log: line => output.appendLine(line),
        });
        hr.onState = () => this.render();
        hr.onDiagnostics = d => {
            if (d.compile)
                w.compile = d.compile;
            if (d.problems)
                w.problems = d.problems;
            this.renderDiagnostics();
        };
        hr.onResult = r => this.notify(w, r);
        w.hr = hr;
    }

    saved(file) {
        for (const w of this.list) {
            if (w.hr)
                w.hr.saved(file);
        }
    }

    /** The world of the focused debug session, else the newest */
    current() {
        const active = vscode.debug.activeDebugSession;
        return this.list.find(w => active && w.session.id === active.id) || this.list[this.list.length - 1];
    }

    render() {
        const w = this.current();
        if (!w) {
            this.item.hide();
            return;
        }
        const state = w.hr ? w.hr.state : 'off';
        this.item.text = `${STATE_ICONS[state]} ${STATES[state]}`;
        const rel = w.config.__odRelease;
        const running = rel ? `OpenDream ${rel.tag} (${rel.commit})` : 'OpenDream';
        this.item.tooltip = `${running}: world actions`;
        this.item.show();
    }

    renderDiagnostics() {
        const byFile = new Map();
        const put = (file, d) => {
            if (!byFile.has(file))
                byFile.set(file, []);
            byFile.get(file).push(d);
        };
        for (const w of this.list) {
            for (const c of w.compile) {
                const line = Math.max(0, c.line - 1);
                const col = Math.max(0, c.column - 1);
                const severity = c.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
                const d = new vscode.Diagnostic(new vscode.Range(line, col, line, col + 1), c.message, severity);
                d.source = 'DMCompiler (hot reload)';
                d.code = c.code;
                put(c.file, d);
            }
            for (const p of w.problems) {
                const line = Math.max(0, p.line - 1);
                const text = `${p.message} (hot reload: needs a ${p.needs})`;
                const severity = p.needs === 'rebuild' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
                const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, 1000), text, severity);
                d.source = 'OpenDream hot reload';
                put(p.file || w.dme, d);
            }
        }
        this.diagnostics.clear();
        for (const [file, list] of byFile)
            this.diagnostics.set(vscode.Uri.file(file), list);
    }

    async notify(w, r) {
        const kinds = settings().get('notifications') || {};
        if (r.compileFailed)
            return;  // the status bar and the Problems panel say it
        if (r.unsupported) {
            vscode.window.showInformationMessage('OpenDream: this OpenDream version has no hot reload. F5 and breakpoints work as before.');
            return;
        }
        if (r.error) {
            if (kinds.rebuild !== false)
                this.ask(w, vscode.window.showErrorMessage, `OpenDream hot reload failed: ${r.error}`, ['Restart', 'Show Problems']);
            return;
        }
        if (r.problems.length && kinds.rebuild !== false) {
            if (r.problems.some(p => p.needs === 'rebuild'))
                this.ask(w, vscode.window.showErrorMessage, `OpenDream: ${r.problems.length} change(s) need a rebuild and restart.`, ['Restart', 'Show Problems']);
            else
                this.ask(w, vscode.window.showWarningMessage, `OpenDream: ${r.problems.length} change(s) need a world reboot.`, ['Reboot', 'Restart', 'Show Problems']);
        }
        if (r.counts && r.counts.interface && kinds.reconnect !== false)
            this.ask(w, vscode.window.showInformationMessage, 'OpenDream: the skin or client script changed.', ['Reconnect Clients']);
    }

    async ask(w, show, text, actions) {
        const pick = await show(text, ...actions);
        if (pick)
            await this.action(w, pick);
    }

    async action(w, name) {
        if (!w)
            return;
        switch (name) {
            case 'Reboot': {
                const r = await w.od.serverRequest('reboot', {});
                if (!r.success)
                    vscode.window.showErrorMessage(`OpenDream: reboot failed: ${r.message}`);
                break;
            }
            case 'Reconnect Clients': {
                const r = await w.od.serverRequest('reconnectclients', {});
                if (!r.success)
                    vscode.window.showErrorMessage(`OpenDream: reconnect failed: ${r.message}`);
                else
                    w.od.output(`Reconnect: ${(r.body && r.body.clients) || 0} client(s) told to join again.`, 'console');
                break;
            }
            case 'Restart': {
                const config = Object.assign({}, w.session.configuration);
                const folder = w.session.workspaceFolder;
                await vscode.debug.stopDebugging(w.session);
                await vscode.debug.startDebugging(folder, config, { noDebug: !!config.noDebug });
                break;
            }
            case 'Stop':
                await vscode.debug.stopDebugging(w.session);
                break;
            case 'Show Problems':
                await vscode.commands.executeCommand('workbench.actions.view.problems');
                break;
            case 'Toggle Hot Reload':
                this.toggle(w);
                break;
        }
    }

    toggle(w) {
        if (!w)
            return;
        if (!w.hr) {
            if (w.od.cfg.noDebug && !w.od.internal) {
                vscode.window.showInformationMessage('OpenDream: this world was started with hot reload off and no debugger; restart it to use hot reload.');
                return;
            }
            this.startHotReload(w);
        } else {
            w.hr.setEnabled(!w.hr.enabled);
        }
        this.render();
    }

    async showActions() {
        const w = this.current();
        if (!w) {
            vscode.window.showInformationMessage('OpenDream: no world is running.');
            return;
        }
        const items = ['Reboot', 'Restart', 'Reconnect Clients', 'Toggle Hot Reload', 'Stop'];
        if (w.compile.length || w.problems.length)
            items.push('Show Problems');
        const labels = {
            Reboot: 'Reboot World (world.Reboot(), no compile)', Restart: 'Restart (compile and start again)',
            'Reconnect Clients': 'Reconnect Clients', 'Toggle Hot Reload': w.hr && w.hr.enabled ? 'Turn Hot Reload Off' : 'Turn Hot Reload On',
            Stop: 'Stop', 'Show Problems': 'Show Problems',
        };
        const pick = await vscode.window.showQuickPick(items.map(id => ({ label: labels[id], id })), { placeHolder: 'OpenDream world' });
        if (pick)
            await this.action(w, pick.id);
    }

    command(name) {
        return () => {
            const w = this.current();
            if (!w) {
                vscode.window.showInformationMessage('OpenDream: no world is running.');
                return undefined;
            }
            return this.action(w, name);
        };
    }
}

const worlds = new Worlds();

class TaskProvider {
    provideTasks() {
        const dir = folderOf();
        const tasks = [];
        try {
            const bins = binaries();
            if (dir && bins.compiler)
                tasks.push(compileTask(dir, dmeOf(dir), bins));
            if (bins.source)
                tasks.push(buildEngineTask(bins));
        } catch { /* no path set yet: no tasks */ }
        return tasks;
    }

    resolveTask(task) {
        const d = task.definition;
        try {
            const bins = binaries();
            if (d.action === 'compile') {
                const dir = folderOf();
                const t = compileTask(dir, dmeOf(dir, { dme: d.dme }), bins);
                return new vscode.Task(d, task.scope || vscode.TaskScope.Workspace, task.name || t.name, TYPE, t.execution, '$opendream-dmcompiler');
            }
            if (d.action === 'build-engine' && bins.source)
                return new vscode.Task(d, task.scope || vscode.TaskScope.Workspace, task.name || 'build OpenDream', TYPE,
                    buildEngineTask(bins).execution, '$msCompile');
        } catch (e) {
            output.appendLine(`[tasks] ${e.message}`);
        }
        return undefined;
    }
}

function startSession(noDebug) {
    const folder = (vscode.workspace.workspaceFolders || [])[0];
    return vscode.debug.startDebugging(folder, { type: TYPE, request: 'launch', name: 'OpenDream', noDebug }, { noDebug });
}

async function downloadCommand() {
    let version = versionOf();
    if (!version) {
        version = await vscode.window.showInputBox({
            prompt: 'OpenDream release to download: a tag (good-...) or latest', value: 'latest',
        });
        if (!version)
            return;
        version = version.trim();
    }
    try {
        const rel = await ensureRelease(version);
        const how = rel.downloaded ? 'downloaded' : 'already downloaded';
        vscode.window.showInformationMessage(`OpenDream ${rel.tag} (${rel.commit}) ${how}.`);
    } catch (e) {
        releaseError(e);
    }
}

async function manageCommand() {
    const r = releasesFor();
    const have = r.list();
    if (!have.length) {
        vscode.window.showInformationMessage('OpenDream: no release is downloaded.');
        return;
    }
    const picks = await vscode.window.showQuickPick(have.map(h => ({
        label: h.tag, description: `build ${h.commit}`, detail: `${h.folder}, downloaded ${h.downloaded || '?'}`, tag: h.tag,
    })), { canPickMany: true, placeHolder: 'Downloaded OpenDream releases: pick the ones to delete' });
    if (!picks || !picks.length)
        return;
    const inUse = new Set(worlds.list.map(w => w.config.__odRelease && w.config.__odRelease.tag).filter(Boolean));
    for (const p of picks) {
        if (inUse.has(p.tag)) {
            vscode.window.showWarningMessage(`OpenDream ${p.tag} is running; stop it first.`);
            continue;
        }
        try {
            r.remove(p.tag);
        } catch (e) {
            vscode.window.showErrorMessage(`OpenDream: cannot delete ${p.tag}: ${e.message}`);
        }
    }
}

function activate(context) {
    output = vscode.window.createOutputChannel('OpenDream');
    context.subscriptions.push(output);
    const storage = (context.globalStorageUri && context.globalStorageUri.fsPath) || context.globalStoragePath;
    releases = new Releases({ storage: path.join(storage, 'releases'), log: line => output.appendLine(line) });
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.downloadRelease', downloadCommand));
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.manageReleases', manageCommand));
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(TYPE, new ConfigProvider()));
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(TYPE, new ConfigProvider(),
        vscode.DebugConfigurationProviderTriggerKind.Dynamic));
    context.subscriptions.push(vscode.debug.registerDebugAdapterDescriptorFactory(TYPE, new AdapterFactory()));
    context.subscriptions.push(vscode.tasks.registerTaskProvider(TYPE, new TaskProvider()));

    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.compile', async () => {
        try {
            const ok = await compile(folderOf());
            vscode.window.setStatusBarMessage(ok ? 'OpenDream: compiled' : 'OpenDream: compile failed', 5000);
        } catch (e) {
            vscode.window.showErrorMessage(`OpenDream: ${e.message}`);
        }
    }));
    worlds.init(context);
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.rebootWorld', worlds.command('Reboot')));
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.reconnectClients', worlds.command('Reconnect Clients')));
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.toggleHotReload', worlds.command('Toggle Hot Reload')));
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.showWorldActions', () => worlds.showActions()));
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.run', () => startSession(true)));
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.debug', () => startSession(false)));
    context.subscriptions.push(vscode.commands.registerCommand('opendreamDebug.buildEngine', async () => {
        try {
            const bins = binaries();
            if (!bins.source)
                throw new Error('opendreamDebug.path is not an OpenDream source checkout (no OpenDream.slnx).');
            await runTask(buildEngineTask(bins));
        } catch (e) {
            vscode.window.showErrorMessage(`OpenDream: ${e.message}`);
        }
    }));

    for (const [cmd, text, tip] of [
        ['opendreamDebug.compile', '$(gear) OD compile', 'OpenDream: compile the .dme'],
        ['opendreamDebug.run', '$(play) OD run', 'OpenDream: run without debugging (Ctrl+F5)'],
    ]) {
        const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
        item.text = text;
        item.tooltip = tip;
        item.command = cmd;
        item.show();
        context.subscriptions.push(item);
    }
}

function deactivate() {
    // The editor is closing: kill every tree now, synchronously
    for (const s of sessions)
        s.dispose(true);
    sessions.clear();
}

module.exports = { activate, deactivate };
