'use strict';
// A stub 'vscode' module for loading out/extension.js in plain node. It records what the extension shows and
// sets; messages answer with the first queued pick (stub.answers) or nothing.
const Module = require('module');

function makeStub(gameDir, conf) {
    const disposable = { dispose() {} };
    const rec = {
        extensions: [], commands: {}, debugTypes: [], taskTypes: [], providers: {}, factories: {}, taskProviders: {}, messages: [], diagnostics: new Map(), saveHandlers: [],
        watchers: [], started: [], stopped: [], executed: [], items: [], answers: [], progress: [],
    };
    class Task { constructor(definition, scope, name, source, execution, matcher) { Object.assign(this, { definition, scope, name, source, execution, matcher }); } }
    class EventEmitter {
        constructor() {
            this.listeners = [];
            this.event = f => { this.listeners.push(f); return disposable; };
        }
        fire(e) { for (const f of this.listeners) f(e); }
        dispose() { this.listeners = []; }
    }
    const message = kind => (text, ...actions) => {
        rec.messages.push({ kind, text, actions: actions.map(a => a.title) });
        const pick = rec.answers.shift();
        return Promise.resolve(actions.find(a => a.title === pick));
    };
    const vscode = {
        workspace: {
            workspaceFolders: [{ uri: { fsPath: gameDir } }],
            getConfiguration: () => ({ get: k => conf[k] }),
            onDidSaveTextDocument: f => { rec.saveHandlers.push(f); return disposable; },
            createFileSystemWatcher: glob => {
                const w = { glob, change: [], create: [], onDidChange: f => w.change.push(f), onDidCreate: f => w.create.push(f), dispose() {} };
                rec.watchers.push(w);
                return w;
            },
        },
        window: {
            createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
            createStatusBarItem: () => {
                const item = { text: '', shown: false, show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} };
                rec.items.push(item);
                return item;
            },
            showErrorMessage: message('error'),
            showWarningMessage: message('warning'),
            showInformationMessage: message('info'),
            showQuickPick: (items, opts) => Promise.resolve(Promise.resolve(items).then(list => {
                rec.messages.push({ kind: 'pick', items: list.map(i => i.label) });
                const want = rec.answers.shift();
                const found = list.find(i => i.action === want || i.label === want);
                if (opts && opts.canPickMany)
                    return found ? [found] : [];
                return found;
            })),
            showInputBox: () => Promise.resolve(rec.answers.shift()),
            // rec.cancelOnProgress: the user presses Cancel at the first progress with bytes
            withProgress: (opts, task) => {
                const cancelers = [];
                const progress = {
                    report: p => {
                        rec.progress.push(p);
                        if (rec.cancelOnProgress && p.increment > 0) {
                            rec.cancelOnProgress = false;
                            for (const f of cancelers) f();
                        }
                    },
                };
                return task(progress, { onCancellationRequested: f => { cancelers.push(f); return disposable; } });
            },
            setStatusBarMessage: () => disposable,
        },
        languages: {
            createDiagnosticCollection: () => ({
                set: (uri, list) => rec.diagnostics.set(uri.fsPath, list),
                clear: () => rec.diagnostics.clear(),
                dispose() {},
            }),
        },
        debug: {
            activeDebugSession: undefined,
            registerDebugConfigurationProvider: (t, p) => { rec.debugTypes.push(t); rec.provider = rec.provider || p; rec.providers[t] = rec.providers[t] || p; return disposable; },
            registerDebugAdapterDescriptorFactory: (t, f) => {
                if (rec.factories[t])
                    throw new Error('a DebugAdapterDescriptorFactory can only be registered once per a type.');
                rec.factories[t] = f;
                rec.factory = rec.factory || f;
                return disposable;
            },
            onDidChangeActiveDebugSession: () => disposable,
            startDebugging: (folder, config, opts) => { rec.started.push({ folder, config, opts }); return Promise.resolve(true); },
            stopDebugging: s => { rec.stopped.push(s); return Promise.resolve(); },
        },
        extensions: { getExtension: id => rec.extensions.includes(id) ? { id } : undefined },
        tasks: { registerTaskProvider: (t, p) => { rec.taskTypes.push(t); rec.taskProviders[t] = p; rec.tasks = rec.tasks || p; return disposable; } },
        commands: {
            registerCommand: (c, f) => { rec.commands[c] = f; return disposable; },
            executeCommand: (c, ...a) => { rec.executed.push([c, ...a]); return Promise.resolve(); },
        },
        Task, ProcessExecution: class { constructor(exe, args, opts) { Object.assign(this, { exe, args, opts }); } },
        TaskScope: { Workspace: 2 }, TaskGroup: { Build: 'build' }, TaskRevealKind: { Silent: 2 },
        StatusBarAlignment: { Left: 1 }, DebugConfigurationProviderTriggerKind: { Dynamic: 2 }, ProgressLocation: { Notification: 15 },
        DiagnosticSeverity: { Error: 0, Warning: 1 },
        Range: class { constructor(l1, c1, l2, c2) { Object.assign(this, { start: { line: l1, character: c1 }, end: { line: l2, character: c2 } }); } },
        Diagnostic: class { constructor(range, message, severity) { Object.assign(this, { range, message, severity }); } },
        Uri: { file: p => ({ fsPath: p }) },
        EventEmitter,
        DebugAdapterInlineImplementation: class { constructor(a) { this.adapter = a; } },
    };
    const load = Module._load;
    Module._load = function (name, ...rest) { return name === 'vscode' ? vscode : load.call(this, name, ...rest); };
    return { vscode, rec };
}

module.exports = { makeStub };
