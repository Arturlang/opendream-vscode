// The compile and engine build tasks
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { dmeOf, folderOf, gameOf, Overrides, programsOf, setting, TYPE } from './config';
import { compilerPath, listDmes, Programs, relativeTo } from './paths';

const DM_MATCHER = '$opendream-dmcompiler';
// VS Code labels a task "<source>: <name>". A preLaunchTask looks for "OpenDream: compile <name>.dme".
const SOURCE = 'OpenDream';

/** Arguments for a compile task, with --incremental if DMCompiler has it */
async function compileArgs(compiler: string): Promise<string[]> {
    const args = [...setting('compilerArgs')];
    if (!setting('incrementalCompile'))
        return args;
    const help = await new Promise<string>(resolve => {
        execFile(compiler, ['--help'], { windowsHide: true, timeout: 10000 }, (_error, stdout) => resolve(stdout));
    });
    if (help.includes('--incremental'))
        args.push('--incremental');
    return args;
}

function compileTask(folder: string, dme: string, compiler: string, args: string[]): vscode.Task {
    const name = relativeTo(folder, dme);
    const scope = vscode.workspace.workspaceFolders?.find(f => f.uri.fsPath === folder) || vscode.TaskScope.Workspace;
    const task = new vscode.Task({ type: TYPE, action: 'compile', dme: name }, scope, `compile ${name}`, SOURCE,
        new vscode.ProcessExecution(compiler, [...args, compilerPath(dme)], { cwd: path.dirname(dme) }), DM_MATCHER);
    task.group = vscode.TaskGroup.Build;
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, clear: true };
    return task;
}

function buildEngineTask(source: string): vscode.Task {
    // Don't leave MSBuild nodes or compiler servers running after the build
    const env = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1' };
    const args = ['build', 'OpenDream.slnx', '-c', 'Release', '-p:UseSharedCompilation=false', '-p:NuGetAudit=false', '-v', 'q'];
    const task = new vscode.Task({ type: TYPE, action: 'build-engine' }, vscode.TaskScope.Workspace, 'build OpenDream', SOURCE,
        new vscode.ProcessExecution('dotnet', args, { cwd: source, env }), '$msCompile');
    task.group = vscode.TaskGroup.Build;
    return task;
}

/** Run a task and wait for its exit code, undefined if it was terminated */
async function runTask(task: vscode.Task): Promise<number | undefined> {
    const execution = await vscode.tasks.executeTask(task);
    return new Promise(resolve => {
        const finish = (code: number | undefined) => {
            processEnd.dispose();
            taskEnd.dispose();
            resolve(code);
        };
        const processEnd = vscode.tasks.onDidEndTaskProcess(e => {
            if (e.execution === execution)
                finish(e.exitCode);
        });
        const taskEnd = vscode.tasks.onDidEndTask(e => {
            if (e.execution === execution)
                setTimeout(() => finish(undefined), 500);
        });
    });
}

function compilerOf(programs: Programs): string {
    if (!programs.compiler)
        throw new Error("There's no DMCompiler next to the OpenDream server.");
    return programs.compiler;
}

/** The .dme files a folder has compile tasks for, with the one from opendreamDebug.dme first */
function dmesToCompile(folder: string): string[] {
    const dmes = listDmes(folder);
    const given = setting('dme') && dmeOf({ __folder: folder });
    if (given && fs.existsSync(given))
        return [given, ...dmes.filter(d => d !== given)];
    return dmes;
}

export async function compile(config: Overrides = {}): Promise<boolean> {
    const compiler = compilerOf(programsOf(config));
    const task = compileTask(folderOf(config), gameOf(config).dme, compiler, await compileArgs(compiler));
    return await runTask(task) === 0;
}

/** Throws if there's nothing to compile with, since VS Code would only say that it can't find the task */
export function checkCompiler(): void {
    compilerOf(programsOf());
}

export async function buildEngine(): Promise<void> {
    const { source } = programsOf();
    if (!source)
        throw new Error("opendreamDebug.path isn't an OpenDream checkout, so there's nothing to build.");
    await runTask(buildEngineTask(source));
}

export class TaskProvider implements vscode.TaskProvider {
    constructor(private readonly type: string, private readonly log: (line: string) => void) {}

    async provideTasks(): Promise<vscode.Task[]> {
        const tasks: vscode.Task[] = [];
        // The old type only runs tasks that are already in a tasks.json
        if (this.type !== TYPE)
            return tasks;
        try {
            const { compiler, source } = programsOf();
            if (source)
                tasks.push(buildEngineTask(source));
            if (compiler) {
                const args = await compileArgs(compiler);
                for (const { uri } of vscode.workspace.workspaceFolders || [])
                    tasks.push(...dmesToCompile(uri.fsPath).map(dme => compileTask(uri.fsPath, dme, compiler, args)));
            }
        } catch { /* nothing to run until the settings are in */ }
        return tasks;
    }

    async resolveTask(task: vscode.Task): Promise<vscode.Task | undefined> {
        const definition = task.definition;
        const scope = task.scope || vscode.TaskScope.Workspace;
        try {
            const programs = programsOf();
            if (!definition.action || definition.action === 'compile') {
                const folder = typeof scope === 'object' ? scope.uri.fsPath : folderOf();
                const compiler = compilerOf(programs);
                const dme = dmeOf({ __folder: folder, dme: definition.dme });
                const t = compileTask(folder, dme, compiler, await compileArgs(compiler));
                return new vscode.Task(definition, scope, task.name || t.name, SOURCE, t.execution, DM_MATCHER);
            }
            if (definition.action === 'build-engine' && programs.source) {
                const t = buildEngineTask(programs.source);
                return new vscode.Task(definition, scope, task.name || t.name, SOURCE, t.execution, '$msCompile');
            }
        } catch (e) {
            this.log(`[tasks] ${(e as Error).message}`);
        }
        return undefined;
    }
}
