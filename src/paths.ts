// Finds the OpenDream programs in a built checkout or a release folder
import * as fs from 'fs';
import * as path from 'path';

export interface Programs {
    server: string;
    client: string | null;
    compiler: string | null;
    /** The checkout, when it can be built */
    source: string | null;
}

interface Layout {
    server: string;
    clients: string[];
    compiler: string;
    source?: string;
}

const LAYOUTS: Layout[] = [
    // Built checkout
    { server: 'bin/Content.Server/OpenDreamServer', clients: ['bin/Content.Client/OpenDreamClient'], compiler: 'bin/DMCompiler/DMCompiler', source: 'OpenDream.slnx' },
    // Release with server/ and client/ side by side. The Linux client has its program in bin/ only.
    { server: 'server/OpenDreamServer', clients: ['client/OpenDreamClient', 'client/bin/Content.Client/OpenDreamClient'], compiler: 'server/DMCompiler' },
    // Linux archives unpacked by hand
    { server: 'server-linux/OpenDreamServer', clients: ['client-linux/bin/Content.Client/OpenDreamClient'], compiler: 'server-linux/DMCompiler' },
    // The server folder of a release
    {
        server: 'OpenDreamServer', compiler: 'DMCompiler',
        clients: ['../client/OpenDreamClient', '../client/bin/Content.Client/OpenDreamClient', '../client-linux/bin/Content.Client/OpenDreamClient'],
    },
];

export function resolve(root: string | undefined, platform = process.platform): Programs {
    if (!root)
        throw new Error('Set "opendreamDebug.path" to an OpenDream build or release folder.');
    const exe = platform === 'win32' ? '.exe' : '';
    const find = (...files: string[]) => files.map(f => path.resolve(root, f + exe)).find(f => fs.existsSync(f)) ?? null;
    for (const l of LAYOUTS) {
        const server = find(l.server);
        if (!server)
            continue;
        const source = l.source && fs.existsSync(path.join(root, l.source)) ? path.resolve(root) : null;
        return { server, client: find(...l.clients), compiler: find(l.compiler), source };
    }
    throw new Error(`No OpenDreamServer${exe} under ${root} (looked in bin/Content.Server, server/ and the folder itself).`);
}

/** The given .dme (absolute or relative to the folder), else the first one in the folder */
export function findDme(folder: string, given?: string): string {
    if (given)
        return path.resolve(folder, given);
    const dmes = fs.readdirSync(folder).filter(f => f.toLowerCase().endsWith('.dme')).sort();
    if (!dmes.length)
        throw new Error(`No .dme in ${folder}; set "dme" in the launch configuration.`);
    return path.join(folder, dmes[0]);
}

export function jsonOf(dme: string): string {
    return dme.replace(/\.dme$/i, '.json');
}
