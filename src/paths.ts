// Finds the OpenDream programs in a built checkout or a release folder
import * as fs from 'fs';
import * as path from 'path';

export interface Programs {
    server: string;
    client: string | null;
    compiler: string | null;
    source: string | null;
}

interface Layout {
    server: string;
    clients: string[];
    compiler: string;
    source?: string;
}

const LAYOUTS: Layout[] = [
    { server: 'bin/Content.Server/OpenDreamServer', clients: ['bin/Content.Client/OpenDreamClient'], compiler: 'bin/DMCompiler/DMCompiler', source: 'OpenDream.slnx' },
    // Release with server/ and client/ side by side. The Linux client's binary is only in bin/.
    { server: 'server/OpenDreamServer', clients: ['client/OpenDreamClient', 'client/bin/Content.Client/OpenDreamClient'], compiler: 'server/DMCompiler' },
    // Manually unpacked Linux archives
    { server: 'server-linux/OpenDreamServer', clients: ['client-linux/bin/Content.Client/OpenDreamClient'], compiler: 'server-linux/DMCompiler' },
    // The server folder of a release
    {
        server: 'OpenDreamServer', compiler: 'DMCompiler',
        clients: ['../client/OpenDreamClient', '../client/bin/Content.Client/OpenDreamClient', '../client-linux/bin/Content.Client/OpenDreamClient'],
    },
];

export function resolve(root: string | undefined, platform = process.platform): Programs {
    if (!root)
        throw new Error('Set opendreamDebug.path to your OpenDream folder, or opendreamDebug.version to a release.');
    const exe = platform === 'win32' ? '.exe' : '';
    const find = (...files: string[]) => files.map(f => path.resolve(root, f + exe)).find(f => fs.existsSync(f)) ?? null;
    for (const l of LAYOUTS) {
        const server = find(l.server);
        if (!server)
            continue;
        const source = l.source && fs.existsSync(path.join(root, l.source)) ? path.resolve(root) : null;
        return { server, client: find(...l.clients), compiler: find(l.compiler), source };
    }
    throw new Error(`There's no OpenDream server in ${root}. Check the path in your settings.`);
}

/** Every .dme directly in the folder */
export function listDmes(folder: string): string[] {
    return fs.readdirSync(folder).filter(f => f.toLowerCase().endsWith('.dme')).sort().map(f => path.join(folder, f));
}

export function findDme(folder: string, given?: string): string {
    if (given)
        return path.resolve(folder, given);
    const dmes = listDmes(folder);
    if (!dmes.length)
        throw new Error(`There's no .dme file in ${folder}. Set opendreamDebug.dme to the one to run.`);
    return dmes[0];
}

/** Path relative to the game folder, with forward slashes on every platform */
export function relativeTo(folder: string, file: string): string {
    return path.relative(folder, file).split(path.sep).join('/');
}

export function jsonOf(dme: string): string {
    return dme.replace(/\.dme$/i, '.json');
}

/** The .dme path for DMCompiler, whose cache is case sensitive. VS Code mixes c: and C:. */
export function compilerPath(dme: string): string {
    return dme.replace(/^[a-z]:/, drive => drive.toUpperCase());
}

export function dmeOfJson(json: string): string {
    return json.replace(/\.json$/i, '.dme');
}
