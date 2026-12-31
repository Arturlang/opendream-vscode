// Settings and launch configurations, and the OpenDream programs they point to
import * as path from 'path';
import * as vscode from 'vscode';
import * as paths from './paths';
import { CancelToken, Cancelled, LocalRelease, Releases } from './release';

export const TYPE = 'opendream';
/** What the type used to be called. Old launch.json and tasks.json files still use it. */
export const OLD_TYPE = 'opendream-od';

export interface Settings {
    path: string;
    version: string;
    releaseRepository: string;
    dme: string;
    compilerArgs: string[];
    incrementalCompile: boolean;
    serverPort: number;
    startClient: boolean;
    clientCount: number;
    serverCvars: string[];
    clientCvars: string[];
    breakOnRuntime: boolean;
    endWhenClientsClose: boolean;
    notifications: { rebuild?: boolean; reconnect?: boolean };
}

/** A launch configuration. The fields with __ are filled in when a session starts. */
export interface OdDebugConfig extends vscode.DebugConfiguration {
    dme?: string;
    json_path?: string;
    preLaunchTask?: unknown;
    compile?: boolean;
    openDreamPath?: string;
    version?: string;
    stopOnEntry?: boolean;
    clients?: number;
    serverCvars?: string[];
    clientCvars?: string[];
    hotReload?: boolean;
    noDebug?: boolean;
    __folder?: string;
    __odRoot?: string;
    __odRelease?: { tag: string; commit?: string };
}

export type Overrides = Partial<OdDebugConfig>;

interface TestProgram {
    exe: string;
    prefix: string[];
}

/** Test-only overrides for the server and compiler binaries */
export let testPrograms: { server?: TestProgram; compiler?: TestProgram } = {};

export function setTestPrograms(programs: typeof testPrograms): void {
    testPrograms = programs;
}

let releaseStore: Releases;

export function initReleases(storage: string, log: (line: string) => void): void {
    releaseStore = new Releases({ storage, repo: setting('releaseRepository'), log });
}

export function releases(): Releases {
    const repo = setting('releaseRepository').trim();
    if (releaseStore.repo !== repo)
        releaseStore = new Releases({ storage: releaseStore.storage, repo, log: releaseStore.log });
    return releaseStore;
}

export function setting<K extends keyof Settings>(name: K): Settings[K] {
    return vscode.workspace.getConfiguration('opendreamDebug').get(name) as Settings[K];
}

/** The game folder from the launch config, or the first workspace folder if it has none */
export function folderOf(config: Overrides = {}): string {
    const folder = config.__folder || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!folder)
        throw new Error('Open the folder of your game first.');
    return folder;
}

export function dmeOf(config: Overrides = {}): string {
    return paths.findDme(folderOf(config), config.dme || setting('dme'));
}

/** The compiled json to run and the .dme it was compiled from */
export function gameOf(config: Overrides = {}): { dme: string; json: string } {
    if (!config.json_path) {
        const dme = dmeOf(config);
        return { dme, json: paths.jsonOf(dme) };
    }
    const json = path.resolve(folderOf(config), config.json_path);
    return { dme: config.dme ? dmeOf(config) : paths.dmeOfJson(json), json };
}

/** True if the preLaunchTask is one of our compile tasks */
export function compilesInTask(config: Overrides): boolean {
    return typeof config.preLaunchTask === 'string' && config.preLaunchTask.startsWith('OpenDream: compile ');
}

export function shouldCompile(config: Overrides): boolean {
    return config.compile ?? !(config.json_path || compilesInTask(config));
}

/** Release tag to run, or '' to use opendreamDebug.path */
export function versionOf(config: Overrides = {}): string {
    return (config.version || setting('version') || '').trim();
}

export function programsOf(config: Overrides = {}): paths.Programs {
    if (config.__odRoot)
        return paths.resolve(config.__odRoot);
    const version = versionOf(config);
    if (!version)
        return paths.resolve(config.openDreamPath || setting('path'));
    const tag = releases().localTag(version);
    if (!tag)
        throw new Error(`OpenDream ${version} isn't downloaded yet. Run "OpenDream: Download release" first.`);
    return paths.resolve(releases().folder(tag));
}

/** Download a version if it isn't there yet, with a progress notification that can be cancelled */
export async function ensureRelease(version: string): Promise<LocalRelease & { isNew: boolean }> {
    const r = releases();
    const why = r.unsupported();
    if (why)
        throw new Error(why);
    const have = version === 'latest' ? null : r.local(version);
    if (have)
        return { ...have, isNew: false };
    return vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title: 'OpenDream', cancellable: true,
    }, async (progress, cancel) => {
        const token = new CancelToken();
        cancel.onCancellationRequested(() => token.cancel());
        let last = 0;
        return r.ensure(version, (message, fraction) => {
            let increment: number | undefined;
            if (fraction !== undefined) {
                increment = Math.max(0, fraction * 100 - last);
                last = fraction * 100;
            }
            progress.report({ message, increment });
        }, token);
    });
}

export function showReleaseError(e: unknown): void {
    if (e instanceof Cancelled)
        void vscode.window.showInformationMessage('The OpenDream download was cancelled.');
    else
        void vscode.window.showErrorMessage(`Couldn't download OpenDream: ${(e as Error).message}`);
}

export function showError(e: unknown): void {
    void vscode.window.showErrorMessage((e as Error).message);
}

export function storageOf(context: vscode.ExtensionContext): string {
    return path.join(context.globalStorageUri.fsPath, 'releases');
}
