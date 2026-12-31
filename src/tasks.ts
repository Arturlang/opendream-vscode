// The compile and engine build tasks
import * as path from 'path';
import * as vscode from 'vscode';
import { dmeOf, folderOf, Overrides, programsOf, setting, TYPE } from './config';
import { Programs } from './paths';

const DM_MATCHER = '$opendream-dmcompiler';

function compileTask(folder: string, dme: string, compiler: string): vscode.Task {
    const task = new vscode.Task({ type: TYPE, action: 'compile', dme: path.relative(folder, dme) },
        vscode.TaskScope.Workspace, 'compile', TYPE,
        new vscode.ProcessExecution(compiler, [...setting('compilerArgs'), dme], { cwd: path.dirname(dme) }), DM_MATCHER);
    task.group = vscode.TaskGroup.Build;
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Silent, clear: true };
    return task;
}

function buildEngineTask(source: string): vscode.Task {
    // Don't leave MSBuild nodes or compiler servers running after the build
    const env = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1' };
    const args = ['build', 'OpenDream.slnx', '-c', 'Release', '-p:UseSharedCompilation=false', '-p:NuGetAudit=false', '-v', 'q'];
    const task = new vscode.Task({ type: TYPE, action: 'build-engine' }, vscode.TaskScope.Workspace, 'build OpenDream', TYPE,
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

export async function compile(config: Overrides = {}): Promise<boolean> {
    const compiler = compilerOf(programsOf(config));
    return await runTask(compileTask(folderOf(config), dmeOf(config), compiler)) === 0;
}

export async function buildEngine(): Promise<void> {
    const { source } = programsOf();
    if (!source)
        throw new Error("opendreamDebug.path isn't an OpenDream checkout, so there's nothing to build.");
    await runTask(buildEngineTask(source));
}

export class TaskProvider implements vscode.TaskProvider {
    constructor(private readonly type: string, private readonly log: (line: string) => void) {}

    provideTasks(): vscode.Task[] {
        const tasks: vscode.Task[] = [];
        // The old type only runs tasks that are already in a tasks.json
        if (this.type !== TYPE)
            return tasks;
        try {
            const { compiler, source } = programsOf();
            if (source)
                tasks.push(buildEngineTask(source));
            if (compiler)
                tasks.push(compileTask(folderOf(), dmeOf(), compiler));
        } catch { /* nothing to run until the settings are in */ }
        return tasks;
    }

    resolveTask(task: vscode.Task): vscode.Task | undefined {
        const definition = task.definition;
        const scope = task.scope || vscode.TaskScope.Workspace;
        try {
            const programs = programsOf();
            if (definition.action === 'compile') {
                const t = compileTask(folderOf(), dmeOf({ dme: definition.dme }), compilerOf(programs));
                return new vscode.Task(definition, scope, task.name || t.name, TYPE, t.execution, DM_MATCHER);
            }
            if (definition.action === 'build-engine' && programs.source) {
                const t = buildEngineTask(programs.source);
                return new vscode.Task(definition, scope, task.name || t.name, TYPE, t.execution, '$msCompile');
            }
        } catch (e) {
            this.log(`[tasks] ${(e as Error).message}`);
        }
        return undefined;
    }
}
