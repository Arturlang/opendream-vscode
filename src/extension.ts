// Extension entry point. Registers the commands, the debugger and the tasks.
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    compilesInTask, dmeOf, ensureRelease, folderOf, gameOf, initReleases, OdDebugConfig, OLD_TYPE, programsOf, releases,
    setting, shouldCompile, showError, showReleaseError, storageOf, testPrograms, TYPE, versionOf,
} from './config';
import { DapMessage } from './dap';
import { jsonOf, relativeTo } from './paths';
import { releaseName } from './release';
import { OdSession } from './session';
import { buildEngine, checkCompiler, compile, TaskProvider } from './tasks';
import { Worlds } from './worlds';

const LAUNCH = { type: TYPE, request: 'launch', name: 'Compile and run (OpenDream)' };

// The official extension, which uses the same debugger type
const OFFICIAL_EXTENSION = 'ss13.opendream';

let worlds: Worlds | undefined;

async function prepareTask(): Promise<boolean> {
    const version = versionOf();
    if (version) {
        try {
            await ensureRelease(version);
        } catch (e) {
            showReleaseError(e);
            return false;
        }
    }
    try {
        checkCompiler();
    } catch (e) {
        showError(e);
        return false;
    }
    return true;
}

/** The .dme for ${command:CurrentDME}, relative to the game folder. Undefined cancels the launch. */
function currentDme(config?: OdDebugConfig): string | undefined {
    try {
        return relativeTo(folderOf(config), dmeOf(config));
    } catch (e) {
        showError(e);
        return undefined;
    }
}

function currentJson(config?: OdDebugConfig): string | undefined {
    const dme = currentDme(config);
    return dme && jsonOf(dme);
}

class ConfigProvider implements vscode.DebugConfigurationProvider {
    provideDebugConfigurations(): vscode.DebugConfiguration[] {
        return [{ ...LAUNCH }];
    }

    async resolveDebugConfiguration(folder: vscode.WorkspaceFolder | undefined,
        config: OdDebugConfig): Promise<OdDebugConfig | undefined> {
        // F5 with no launch.json
        if (!config.type && !config.request)
            Object.assign(config, LAUNCH);
        // Only ever set below, not by a launch.json
        delete config.__odRoot;
        delete config.__odRelease;
        try {
            config.__folder = folder?.uri.fsPath || folderOf();
        } catch (e) {
            showError(e);
            return undefined;
        }
        // VS Code runs the preLaunchTask next, so OpenDream has to be there already
        if (compilesInTask(config) && !await prepareTask())
            return undefined;
        return config;
    }

    async resolveDebugConfigurationWithSubstitutedVariables(_folder: vscode.WorkspaceFolder | undefined,
        config: OdDebugConfig): Promise<OdDebugConfig | undefined> {
        const version = versionOf(config);
        if (version) {
            try {
                const rel = await ensureRelease(version);
                config.__odRoot = rel.folder;
                config.__odRelease = { tag: rel.tag, commit: rel.commit };
            } catch (e) {
                showReleaseError(e);
                return undefined;
            }
        }
        try {
            programsOf(config);
            const { json } = gameOf(config);
            if (shouldCompile(config) && !await compile(config))
                throw new Error("The game didn't compile. Check the Problems panel.");
            if (!fs.existsSync(json))
                throw new Error(`There's no ${path.basename(json)} in ${path.dirname(json)}. Compile the game first.`);
        } catch (e) {
            showError(e);
            return undefined;
        }
        return config;
    }
}

class AdapterFactory implements vscode.DebugAdapterDescriptorFactory {
    constructor(private readonly running: Worlds, private readonly log: (line: string) => void) {}

    createDebugAdapterDescriptor(session: vscode.DebugSession): vscode.DebugAdapterDescriptor {
        const config = session.configuration as OdDebugConfig;
        const programs = programsOf(config);
        const { dme, json } = gameOf(config);
        const messages = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
        // VS Code drops messages sent before its first request
        let early: DapMessage[] | undefined = [];
        const od = new OdSession({
            serverExe: testPrograms.server?.exe || programs.server,
            serverPrefix: testPrograms.server?.prefix,
            clientExe: programs.client,
            json,
            cwd: path.dirname(dme),
            serverPort: setting('serverPort'),
            clients: setting('startClient') ? config.clients ?? setting('clientCount') : 0,
            serverCvars: [...setting('serverCvars'), ...(config.serverCvars || [])],
            clientCvars: [...setting('clientCvars'), ...(config.clientCvars || [])],
            breakOnRuntime: setting('breakOnRuntime'),
            endWhenClientsClose: setting('endWhenClientsClose'),
            noDebug: !!config.noDebug,
            stopOnEntry: !!config.stopOnEntry,
            hotReload: config.hotReload !== false,
        }, msg => {
            if (early)
                early.push(msg);
            else
                messages.fire(msg);
        }, this.log);
        this.running.add(session, od, programs, dme);
        const rel = config.__odRelease;
        if (rel)
            od.output(`Running ${releaseName(rel)}.`);
        else
            od.output(`Running ${programs.server}.`);
        return new vscode.DebugAdapterInlineImplementation({
            onDidSendMessage: messages.event,
            handleMessage: msg => {
                const waiting = early || [];
                early = undefined;
                for (const m of waiting)
                    messages.fire(m);
                od.handle(msg as DapMessage);
            },
            dispose: () => {
                od.dispose();
                messages.dispose();
            },
        });
    }
}

function startSession(noDebug: boolean): Thenable<boolean> {
    return vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], { ...LAUNCH, noDebug }, { noDebug });
}

async function compileCommand(): Promise<void> {
    try {
        const ok = await compile();
        vscode.window.setStatusBarMessage(ok ? 'Compiled the game' : "The game didn't compile", 5000);
    } catch (e) {
        showError(e);
    }
}

async function downloadCommand(): Promise<void> {
    let version: string | undefined = versionOf();
    if (!version) {
        version = await vscode.window.showInputBox({
            prompt: 'Release to download, like v0.12.0 or latest', value: 'latest',
        });
        version = version?.trim();
        if (!version)
            return;
    }
    try {
        const rel = await ensureRelease(version);
        const text = rel.isNew ? `Downloaded ${releaseName(rel)}.` : `${releaseName(rel)} is already downloaded.`;
        void vscode.window.showInformationMessage(text);
    } catch (e) {
        showReleaseError(e);
    }
}

async function deleteReleasesCommand(running: Worlds): Promise<void> {
    const r = releases();
    const have = r.list();
    if (!have.length) {
        void vscode.window.showInformationMessage('No OpenDream releases are downloaded.');
        return;
    }
    const picks = await vscode.window.showQuickPick(have.map(h => ({
        label: h.tag, description: h.commit, detail: `Downloaded ${new Date(h.downloaded).toLocaleString()} to ${h.folder}`, tag: h.tag,
    })), { canPickMany: true, placeHolder: 'Pick the releases to delete' });
    const inUse = running.tagsInUse();
    for (const { tag } of picks || []) {
        if (inUse.has(tag)) {
            void vscode.window.showWarningMessage(`OpenDream ${tag} is running. Stop it first.`);
            continue;
        }
        try {
            r.remove(tag);
        } catch (e) {
            void vscode.window.showErrorMessage(`Couldn't delete OpenDream ${tag}: ${(e as Error).message}`);
        }
    }
}

function statusButton(command: string, text: string, tooltip: string): vscode.StatusBarItem {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
    Object.assign(item, { command, text, tooltip });
    item.show();
    return item;
}

function registerDebugger(type: string, adapters: AdapterFactory, log: (line: string) => void): vscode.Disposable[] {
    try {
        // Throws if another extension has registered the type already
        const factory = vscode.debug.registerDebugAdapterDescriptorFactory(type, adapters);
        return [factory, vscode.debug.registerDebugConfigurationProvider(type, new ConfigProvider())];
    } catch (e) {
        log(`Couldn't register the ${type} debugger: ${(e as Error).message}`);
        return [];
    }
}

export function activate(context: vscode.ExtensionContext): void {
    const output = vscode.window.createOutputChannel('OpenDream');
    const log = (line: string) => output.appendLine(line);
    initReleases(storageOf(context), log);
    const running = new Worlds();
    worlds = running;

    const commands: Record<string, (config?: OdDebugConfig) => unknown> = {
        compile: compileCommand,
        run: () => startSession(true),
        debug: () => startSession(false),
        buildEngine: () => buildEngine().catch(showError),
        rebootWorld: () => running.command('reboot'),
        reconnectClients: () => running.command('reconnect'),
        toggleHotReload: () => running.command('toggleHotReload'),
        showWorldActions: () => running.showActions(),
        downloadRelease: downloadCommand,
        manageReleases: () => deleteReleasesCommand(running),
        // For ${command:...} in launch.json, not in the command palette
        currentDme,
        currentJson,
    };
    const adapters = new AdapterFactory(running, log);
    context.subscriptions.push(
        output,
        running,
        ...Object.entries(commands).map(([name, run]) => vscode.commands.registerCommand(`opendreamDebug.${name}`, run)),
        ...[TYPE, OLD_TYPE].flatMap(type => [
            ...registerDebugger(type, adapters, log),
            vscode.tasks.registerTaskProvider(type, new TaskProvider(type, log)),
        ]),
        vscode.debug.registerDebugConfigurationProvider(TYPE, new ConfigProvider(), vscode.DebugConfigurationProviderTriggerKind.Dynamic),
        statusButton('opendreamDebug.compile', '$(gear) OD compile', 'Compile the game with OpenDream'),
        statusButton('opendreamDebug.run', '$(play) OD run', 'Run the game on OpenDream without debugging'),
    );
    if (vscode.extensions.getExtension(OFFICIAL_EXTENSION))
        void vscode.window.showWarningMessage('OpenDream Dev Tools registers the same debugger as this extension. Disable OpenDream Dev Tools to debug with this extension.');
}

export function deactivate(): void {
    worlds?.killAll();
}
