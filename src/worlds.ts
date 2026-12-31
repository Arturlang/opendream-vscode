// Tracks the running worlds and their status bar item, Problems markers and actions
import * as fs from 'fs';
import * as vscode from 'vscode';
import { OdDebugConfig, setting, testPrograms } from './config';
import {
    CompileDiagnostic, countOf, forSession, HotReload, HotReloadState, ReloadProblem, ReloadResult, RESOURCE, STATES,
} from './hotreload';
import { Programs } from './paths';
import { releaseName } from './release';
import { OdSession } from './session';

type ActionId = 'reboot' | 'restart' | 'reconnect' | 'toggleHotReload' | 'stop' | 'showProblems';

interface ActionButton extends vscode.MessageItem {
    action: ActionId;
}

interface ActionPick extends vscode.QuickPickItem {
    action: ActionId;
}

const REBOOT: ActionButton = { action: 'reboot', title: 'Reboot' };
const RESTART: ActionButton = { action: 'restart', title: 'Restart' };
const RECONNECT: ActionButton = { action: 'reconnect', title: 'Reconnect clients' };
const SHOW_PROBLEMS: ActionButton = { action: 'showProblems', title: 'Show problems' };

const STATE_ICONS: Record<HotReloadState, string> = {
    reading: '$(sync~spin)', idle: '$(flame)', reloading: '$(sync~spin)', reboot: '$(warning)',
    rebuild: '$(error)', failed: '$(error)', off: '$(circle-slash)',
};

export interface World {
    session: vscode.DebugSession;
    od: OdSession;
    config: OdDebugConfig;
    programs: Programs;
    dme: string;
    hr: HotReload | null;
    compile: CompileDiagnostic[];
    problems: ReloadProblem[];
}

export class Worlds implements vscode.Disposable {
    private list: World[] = [];
    private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -1);
    private readonly diagnostics = vscode.languages.createDiagnosticCollection('opendream-hotreload');
    private readonly subscriptions: vscode.Disposable[] = [this.item, this.diagnostics];

    constructor() {
        this.item.command = 'opendreamDebug.showWorldActions';
        const extensions = [...RESOURCE].map(e => e.slice(1)).join(',');
        const watcher = vscode.workspace.createFileSystemWatcher(`**/*.{${extensions}}`);
        watcher.onDidChange(uri => this.saved(uri.fsPath));
        watcher.onDidCreate(uri => this.saved(uri.fsPath));
        this.subscriptions.push(watcher,
            vscode.workspace.onDidSaveTextDocument(doc => this.saved(doc.uri.fsPath)),
            vscode.debug.onDidChangeActiveDebugSession(() => this.render()));
    }

    dispose(): void {
        for (const s of this.subscriptions)
            s.dispose();
    }

    /** Kill the processes of every world now, for when the editor closes */
    killAll(): void {
        for (const w of this.list)
            w.od.dispose(true);
    }

    add(session: vscode.DebugSession, od: OdSession, programs: Programs, dme: string): void {
        const w: World = { session, od, config: session.configuration as OdDebugConfig, programs, dme, hr: null, compile: [], problems: [] };
        this.list.push(w);
        if (od.cfg.hotReload)
            this.startHotReload(w);
        od.on('ended', () => {
            this.list = this.list.filter(x => x !== w);
            this.renderDiagnostics();
            this.render();
        });
        od.on('rebooting', () => od.output('The world is rebooting.'));
        this.render();
    }

    tagsInUse(): Set<string> {
        return new Set(this.list.flatMap(w => w.config.__odRelease ? [w.config.__odRelease.tag] : []));
    }

    private startHotReload(w: World): void {
        if (!w.programs.compiler) {
            w.od.output("Hot reload is off because there's no DMCompiler next to the server.", 'important');
            return;
        }
        if (!fs.existsSync(w.dme)) {
            w.od.output(`Hot reload is off because there's no ${w.dme}.`, 'important');
            return;
        }
        w.hr = forSession(w.od, {
            compiler: testPrograms.compiler?.exe || w.programs.compiler,
            compilerPrefix: testPrograms.compiler?.prefix,
            compilerArgs: setting('compilerArgs'),
            incremental: setting('incrementalCompile'),
            dme: w.dme,
            json: w.od.cfg.json,
            onState: () => this.render(),
            onDiagnostics: d => {
                w.compile = d.compile || w.compile;
                w.problems = d.problems || w.problems;
                this.renderDiagnostics();
            },
            onResult: r => this.notify(w, r),
        });
    }

    private saved(file: string): void {
        for (const w of this.list)
            w.hr?.saved(file);
    }

    /** The focused debug session's world, or the newest one if none is focused */
    private current(): World | undefined {
        const active = vscode.debug.activeDebugSession;
        return this.list.find(w => w.session.id === active?.id) || this.list[this.list.length - 1];
    }

    private render(): void {
        const w = this.current();
        if (!w) {
            this.item.hide();
            return;
        }
        const state = w.hr ? w.hr.state : 'off';
        this.item.text = `${STATE_ICONS[state]} ${STATES[state]}`;
        const rel = w.config.__odRelease;
        this.item.tooltip = `Running on ${rel ? releaseName(rel) : 'OpenDream'}. Click for world actions.`;
        this.item.show();
    }

    private renderDiagnostics(): void {
        const byFile = new Map<string, vscode.Diagnostic[]>();
        const put = (file: string, range: vscode.Range, text: string, isError: boolean, source: string) => {
            const severity = isError ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
            const d = new vscode.Diagnostic(range, text, severity);
            d.source = source;
            byFile.set(file, [...(byFile.get(file) || []), d]);
            return d;
        };
        for (const w of this.list) {
            for (const c of w.compile) {
                const line = Math.max(0, c.line - 1);
                const col = Math.max(0, c.column - 1);
                const d = put(c.file, new vscode.Range(line, col, line, col + 1), c.message, c.severity === 'error', 'DMCompiler (hot reload)');
                d.code = c.code;
            }
            for (const p of w.problems) {
                const line = Math.max(0, p.line - 1);
                put(p.file || w.dme, new vscode.Range(line, 0, line, 1000), `${p.message} (needs a ${p.needs})`,
                    p.needs === 'rebuild', 'OpenDream hot reload');
            }
        }
        this.diagnostics.clear();
        for (const [file, list] of byFile)
            this.diagnostics.set(vscode.Uri.file(file), list);
    }

    private notify(w: World, r: ReloadResult): void {
        const { rebuild = true, reconnect = true } = setting('notifications') || {};
        switch (r.kind) {
            case 'compileFailed':
                return;  // the status bar and the Problems panel show it
            case 'unsupported':
                void vscode.window.showInformationMessage("Hot reload needs OpenDream v0.9.0 or newer.");
                return;
            case 'failed':
                if (rebuild)
                    void this.ask(w, vscode.window.showErrorMessage(`Hot reload failed: ${r.error}`, RESTART, SHOW_PROBLEMS));
                return;
        }
        if (r.problems.length && rebuild) {
            if (r.problems.some(p => p.needs === 'rebuild'))
                void this.ask(w, vscode.window.showErrorMessage('Rebuild OpenDream and restart the game to get these changes.', RESTART, SHOW_PROBLEMS));
            else
                void this.ask(w, vscode.window.showWarningMessage('Reboot the world to get these changes.', REBOOT, RESTART, SHOW_PROBLEMS));
        }
        if (r.counts.interface && reconnect)
            void this.ask(w, vscode.window.showInformationMessage('The skin or client script changed. Clients get it when they reconnect.', RECONNECT));
    }

    private async ask(w: World, shown: Thenable<ActionButton | undefined>): Promise<void> {
        const pick = await shown;
        if (pick)
            await this.run(w, pick.action);
    }

    private async run(w: World, action: ActionId): Promise<void> {
        switch (action) {
            case 'reboot': {
                const r = await w.od.serverRequest('reboot');
                if (!r.success)
                    void vscode.window.showErrorMessage(`Couldn't reboot the world: ${r.message}`);
                break;
            }
            case 'reconnect': {
                const r = await w.od.serverRequest('reconnectclients');
                if (r.success)
                    w.od.output(`Reconnecting ${countOf(r.body?.clients || 0, 'client')}.`);
                else
                    void vscode.window.showErrorMessage(`Couldn't reconnect the clients: ${r.message}`);
                break;
            }
            case 'restart': {
                const config = { ...w.session.configuration };
                await vscode.debug.stopDebugging(w.session);
                await vscode.debug.startDebugging(w.session.workspaceFolder, config, { noDebug: !!config.noDebug });
                break;
            }
            case 'stop':
                await vscode.debug.stopDebugging(w.session);
                break;
            case 'showProblems':
                await vscode.commands.executeCommand('workbench.actions.view.problems');
                break;
            case 'toggleHotReload':
                this.toggle(w);
                break;
        }
    }

    private toggle(w: World): void {
        if (w.hr) {
            w.hr.setEnabled(!w.hr.enabled);
        } else if (w.od.cfg.noDebug && !w.od.internal) {
            void vscode.window.showInformationMessage('Hot reload is off for this launch configuration. Set hotReload to true in launch.json and start the game again.');
            return;
        } else {
            this.startHotReload(w);
        }
        this.render();
    }

    async command(action: ActionId): Promise<void> {
        const w = this.current();
        if (w)
            await this.run(w, action);
        else
            void vscode.window.showInformationMessage('No world is running.');
    }

    async showActions(): Promise<void> {
        const w = this.current();
        if (!w) {
            void vscode.window.showInformationMessage('No world is running.');
            return;
        }
        const items: ActionPick[] = [
            { action: 'reboot', label: 'Reboot world', description: 'Calls world.Reboot() without compiling' },
            { action: 'restart', label: 'Restart', description: 'Compiles the game and starts it again' },
            { action: 'reconnect', label: 'Reconnect clients' },
            { action: 'toggleHotReload', label: w.hr?.enabled ? 'Turn hot reload off' : 'Turn hot reload on' },
            { action: 'stop', label: 'Stop' },
        ];
        if (w.compile.length || w.problems.length)
            items.push({ action: 'showProblems', label: 'Show problems' });
        const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Pick an action for the running world' });
        if (pick)
            await this.run(w, pick.action);
    }
}
