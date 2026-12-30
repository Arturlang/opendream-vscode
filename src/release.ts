// OpenDream releases downloaded by tag from GitHub, one folder per tag under the extension's storage. No vscode
// import here, so the tests can drive it from plain node against a stand-in server.
import * as cp from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';

export const USER_AGENT = 'opendream-vscode-extension';

interface Endpoint {
    api: string;
    hosts: (RegExp | string)[];
    http: boolean;
}

interface Asset {
    name: string;
    size: number;
    browser_download_url: string;
}

interface GithubRelease {
    tag_name: string;
    draft?: boolean;
    assets?: Asset[];
}

export interface LocalRelease {
    tag: string;
    commit: string;
    folder: string;
    /** When it was downloaded, as an ISO date */
    downloaded: string;
}

export interface ReleaseOptions {
    storage: string;
    repo: string;
    log?(line: string): void;
    /** Set by tests; the platform to get archives for */
    platform?: NodeJS.Platform;
}

/** fraction is missing when the length of a step isn't known */
export type Progress = (message: string, fraction?: number) => void;

const DEFAULT_ENDPOINT: Endpoint = {
    api: 'https://api.github.com',
    // The asset link is on github.com; it redirects to GitHub's asset hosts
    hosts: [/^github\.com$/, /^api\.github\.com$/, /^[a-z0-9-]+\.githubusercontent\.com$/],
    http: false,
};
let endpoint = DEFAULT_ENDPOINT;

/** For tests: a stand-in GitHub on localhost */
export function setTestEndpoint(api: string | null, hosts: string[] = []): void {
    endpoint = api ? { api, hosts, http: true } : DEFAULT_ENDPOINT;
}

export class Cancelled extends Error {
    constructor() {
        super('cancelled');
    }
}

class HttpError extends Error {
    constructor(host: string, readonly status: number | undefined) {
        super(`${host} answered ${status}`);
    }
}

/** cancel() stops the requests and processes that listen to it */
export class CancelToken {
    cancelled = false;
    private readonly listeners: (() => void)[] = [];

    cancel(): void {
        if (this.cancelled)
            return;
        this.cancelled = true;
        for (const f of this.listeners.splice(0))
            f();
    }

    on(f: () => void): void {
        if (this.cancelled)
            f();
        else
            this.listeners.push(f);
    }

    check(): void {
        if (this.cancelled)
            throw new Cancelled();
    }
}

export function allowed(url: string): boolean {
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        return false;
    }
    if (u.protocol !== 'https:' && !(endpoint.http && u.protocol === 'http:'))
        return false;
    return endpoint.hosts.some(h => (h instanceof RegExp ? h.test(u.hostname) : h === u.host));
}

/** GET that follows redirects, each to an allowed host only */
function get(url: string, accept: string, token: CancelToken, hops = 0): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
        if (!allowed(url)) {
            reject(new Error(`refused to connect to ${new URL(url).host} (only GitHub)`));
            return;
        }
        const lib = url.startsWith('https:') ? https : http;
        const req = lib.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: accept } }, res => {
            const status = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
                res.resume();
                if (hops >= 5) {
                    reject(new Error('too many redirects'));
                    return;
                }
                get(new URL(res.headers.location, url).toString(), accept, token, hops + 1).then(resolve, reject);
                return;
            }
            if (status !== 200) {
                res.resume();
                reject(new HttpError(new URL(url).host, status));
                return;
            }
            resolve(res);
        });
        req.setTimeout(30000, () => req.destroy(new Error('no answer within 30 s')));
        req.on('error', reject);
        token.on(() => req.destroy(new Cancelled()));
    });
}

async function getJson(url: string, token: CancelToken): Promise<any> {
    const res = await get(url, 'application/vnd.github+json', token);
    const chunks: Buffer[] = [];
    for await (const c of res)
        chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** good-2026-12-18-10 after good-2026-12-18-9 */
export function compareTags(a: string, b: string): number {
    return a.localeCompare(b, 'en', { numeric: true });
}

/** Archive entries that would land outside the folder */
export function badEntries(listing: string[]): string[] {
    const bad: string[] = [];
    for (const line of listing) {
        const name = line.trim();
        if (!name)
            continue;
        const parts = name.split(/[\\/]+/);
        if (path.isAbsolute(name) || /^[a-zA-Z]:/.test(name) || name.startsWith('/') || name.startsWith('\\') || parts.includes('..'))
            bad.push(name);
    }
    return bad;
}

/** Delete a folder; a file still closing (a destroyed stream, a killed tar) gets a few more tries */
async function removeWhenFree(dir: string): Promise<void> {
    for (let i = 0; i < 20; i++) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
            return;
        } catch {
            await new Promise(r => setTimeout(r, 100));
        }
    }
}

// GitHub is asked for the latest release once per VS Code session
let latestThisSession: string | null = null;

export class Releases {
    readonly storage: string;
    readonly repo: string;
    readonly log: (line: string) => void;
    private readonly platform: NodeJS.Platform;

    constructor(opts: ReleaseOptions) {
        this.storage = opts.storage;
        this.repo = opts.repo;
        this.log = opts.log || (() => {});
        this.platform = opts.platform || process.platform;
    }

    /** For tests: forget the latest release GitHub named */
    static resetSession(): void {
        latestThisSession = null;
    }

    folder(tag: string): string {
        return path.join(this.storage, tag);
    }

    /** A release that's downloaded and complete */
    local(tag: string): LocalRelease | null {
        const dir = this.folder(tag);
        try {
            const info = JSON.parse(fs.readFileSync(path.join(dir, 'opendream-release.json'), 'utf8'));
            return { tag: info.tag, commit: info.commit, folder: dir, downloaded: info.downloaded };
        } catch {
            return null;
        }
    }

    /** Every downloaded release, newest first */
    list(): LocalRelease[] {
        let names: string[] = [];
        try { names = fs.readdirSync(this.storage); } catch { /* none yet */ }
        return names.filter(n => !n.startsWith('.')).map(n => this.local(n)).filter((r): r is LocalRelease => !!r)
            .sort((a, b) => compareTags(b.tag, a.tag));
    }

    remove(tag: string): void {
        const dir = this.folder(tag);
        // Renamed first, so a half deleted folder never counts as a release
        const gone = path.join(this.storage, `.delete-${tag}-${Date.now()}`);
        fs.renameSync(dir, gone);
        fs.rmSync(gone, { recursive: true, force: true });
    }

    /** Why this computer can't use the releases, or null */
    unsupported(): string | null {
        if (this.platform === 'win32')
            return null;
        return `OpenDream releases have a Windows server only (no ${this.platform} server archive). Set "opendreamDebug.path" to an OpenDream build instead.`;
    }

    /** The downloaded tag a version stands for, without asking GitHub */
    localTag(version: string): string | null {
        if (version !== 'latest')
            return this.local(version) ? version : null;
        if (latestThisSession && this.local(latestThisSession))
            return latestThisSession;
        const all = this.list();
        return all.length ? all[0].tag : null;
    }

    /** The tag of a version. Without GitHub, latest is the newest downloaded one. */
    private async resolveTag(version: string, token: CancelToken): Promise<string> {
        if (version !== 'latest')
            return version;
        if (latestThisSession)
            return latestThisSession;
        try {
            const list: GithubRelease[] = await getJson(`${endpoint.api}/repos/${this.repo}/releases?per_page=20`, token);
            // GitHub lists the newest release first
            const tags = list.filter(r => !r.draft).map(r => r.tag_name);
            if (!tags.length)
                throw new Error(`${this.repo} has no releases`);
            latestThisSession = tags[0];
            return tags[0];
        } catch (e) {
            if (e instanceof Cancelled)
                throw e;
            const reason = (e as Error).message;
            const have = this.list();
            if (!have.length)
                throw new Error(`cannot ask GitHub for the newest release (${reason}) and none is downloaded`);
            this.log(`[release] GitHub not reached (${reason}): using ${have[0].tag}, the newest downloaded`);
            return have[0].tag;
        }
    }

    /** The release of a version, downloaded when it isn't there yet; isNew says if it was */
    async ensure(version: string, progress: Progress = () => {}, token = new CancelToken()): Promise<LocalRelease & { isNew: boolean }> {
        const why = this.unsupported();
        if (why)
            throw new Error(why);
        const tag = await this.resolveTag(version, token);
        const have = this.local(tag);
        if (have)
            return { ...have, isNew: false };
        const release: GithubRelease = await getJson(`${endpoint.api}/repos/${this.repo}/releases/tags/${encodeURIComponent(tag)}`, token)
            .catch(e => {
                if (e instanceof HttpError && e.status === 404)
                    throw new Error(`${this.repo} has no release "${tag}"`);
                throw e;
            });
        const assets = release.assets || [];
        const server = assets.find(a => /^OpenDream-server-[0-9a-f]+\.zip$/i.test(a.name));
        const client = assets.find(a => /^OpenDream-client-[0-9a-f]+\.zip$/i.test(a.name));
        if (!server || !client)
            throw new Error(`release ${tag} has no Windows server and client archives (${assets.map(a => a.name).join(', ') || 'no files'})`);
        const commit = /-([0-9a-f]+)\.zip$/i.exec(server.name)![1];
        fs.mkdirSync(this.storage, { recursive: true });
        const tmp = fs.mkdtempSync(path.join(this.storage, `.download-${tag}-`));
        try {
            const total = server.size + client.size;
            let done = 0;
            const files = { server: path.join(tmp, server.name), client: path.join(tmp, client.name) };
            for (const a of [server, client]) {
                await this.download(a, path.join(tmp, a.name), token, n => {
                    done += n;
                    progress(`Downloading OpenDream ${tag}: ${Math.round(done / 1048576)} of ${Math.round(total / 1048576)} MB`, done / total);
                });
            }
            for (const part of ['server', 'client'] as const) {
                progress(`Unpacking the OpenDream ${tag} ${part}`);
                await this.unpack(files[part], path.join(tmp, part), token);
                fs.unlinkSync(files[part]);
            }
            const downloaded = new Date().toISOString();
            const info = { tag, commit, repository: this.repo, downloaded };
            fs.writeFileSync(path.join(tmp, 'opendream-release.json'), JSON.stringify(info, null, 2));
            token.check();
            // Only a complete folder gets the tag's name
            fs.renameSync(tmp, this.folder(tag));
            this.log(`[release] ${tag} (${commit}) downloaded to ${this.folder(tag)}`);
            return { tag, commit, folder: this.folder(tag), downloaded, isNew: true };
        } catch (e) {
            await removeWhenFree(tmp);
            throw token.cancelled ? new Cancelled() : e;
        }
    }

    /** Download one asset. The file gets its name when it's whole and has the size GitHub gave. */
    private async download(asset: Asset, file: string, token: CancelToken, onBytes: (n: number) => void): Promise<void> {
        const part = file + '.part';
        const res = await get(asset.browser_download_url, 'application/octet-stream', token);
        let got = 0;
        await new Promise<void>((resolve, reject) => {
            const out = fs.createWriteStream(part);
            res.on('data', (c: Buffer) => {
                got += c.length;
                onBytes(c.length);
            });
            res.on('error', reject);
            res.on('aborted', () => reject(new Error(`download of ${asset.name} broke off`)));
            out.on('error', reject);
            out.on('finish', () => resolve());
            token.on(() => {
                reject(new Cancelled());
                res.destroy();
                out.destroy();
            });
            res.pipe(out);
        });
        token.check();
        if (got !== asset.size)
            throw new Error(`${asset.name}: got ${got} bytes, GitHub says ${asset.size}`);
        fs.renameSync(part, file);
    }

    private tarExe(): string {
        // The tar of Windows reads zips; one from Git on PATH doesn't
        if (process.platform === 'win32')
            return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        return 'tar';
    }

    private tar(args: string[], token: CancelToken): Promise<string> {
        return new Promise((resolve, reject) => {
            const child = cp.spawn(this.tarExe(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            let err = '';
            child.stdout.on('data', (d: Buffer) => { out += d; });
            child.stderr.on('data', (d: Buffer) => { err += d; });
            token.on(() => child.kill());
            child.on('error', reject);
            child.on('close', code => {
                if (token.cancelled)
                    reject(new Cancelled());
                else if (code !== 0)
                    reject(new Error(`tar failed (${code}): ${err.trim().split(/\r?\n/).slice(-2).join(' ')}`));
                else
                    resolve(out);
            });
        });
    }

    /** Unpack into dir, unless an entry points outside of it */
    private async unpack(archive: string, dir: string, token: CancelToken): Promise<void> {
        const listing = (await this.tar(['-tf', archive], token)).split(/\r?\n/);
        const bad = badEntries(listing);
        if (bad.length)
            throw new Error(`${path.basename(archive)} has entries outside its folder (${bad.slice(0, 3).join(', ')}); not unpacked`);
        fs.mkdirSync(dir, { recursive: true });
        await this.tar(['-xf', archive, '-C', dir], token);
    }
}
