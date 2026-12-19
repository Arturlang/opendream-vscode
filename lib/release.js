'use strict';
// OpenDream releases downloaded by tag from GitHub (server and client archives), one folder per tag under the
// extension's storage. No vscode import: tests drive it from plain node against a stand-in server.
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const USER_AGENT = 'opendream-vscode-extension';
const DEFAULT_ENDPOINT = {
    api: 'https://api.github.com',
    // The asset link is on github.com; it redirects to GitHub's asset hosts
    hosts: [/^github\.com$/, /^api\.github\.com$/, /^[a-z0-9-]+\.githubusercontent\.com$/],
    http: false,
};
let endpoint = DEFAULT_ENDPOINT;

/** Tests only: a stand-in GitHub on localhost. Not reachable from settings. */
function setTestEndpoint(api, hosts) {
    endpoint = api ? { api, hosts, http: true } : DEFAULT_ENDPOINT;
}

class Cancelled extends Error {
    constructor() {
        super('cancelled');
        this.cancelled = true;
    }
}

/** A cancel switch: cancel() stops the requests and processes that listen to it */
class CancelToken {
    constructor() {
        this.cancelled = false;
        this.listeners = [];
    }

    cancel() {
        if (this.cancelled)
            return;
        this.cancelled = true;
        for (const f of this.listeners.splice(0))
            f();
    }

    on(f) {
        if (this.cancelled)
            f();
        else
            this.listeners.push(f);
    }

    check() {
        if (this.cancelled)
            throw new Cancelled();
    }
}

function allowed(url) {
    let u;
    try {
        u = new URL(url);
    } catch {
        return false;
    }
    if (u.protocol !== 'https:' && !(endpoint.http && u.protocol === 'http:'))
        return false;
    return endpoint.hosts.some(h => (h instanceof RegExp ? h.test(u.hostname) : h === u.host));
}

/** GET with redirects; each hop must be an allowed host. Resolves the response stream (status 200). */
function get(url, accept, token, hops = 0) {
    return new Promise((resolve, reject) => {
        if (!allowed(url)) {
            reject(new Error(`refused to connect to ${new URL(url).host} (only GitHub)`));
            return;
        }
        const lib = url.startsWith('https:') ? https : http;
        const req = lib.get(url, { headers: { 'User-Agent': USER_AGENT, Accept: accept } }, res => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                res.resume();
                if (hops >= 5) {
                    reject(new Error('too many redirects'));
                    return;
                }
                get(new URL(res.headers.location, url).toString(), accept, token, hops + 1).then(resolve, reject);
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                const e = new Error(`${new URL(url).host} answered ${res.statusCode}`);
                e.status = res.statusCode;
                reject(e);
                return;
            }
            resolve(res);
        });
        req.setTimeout(30000, () => req.destroy(new Error('no answer within 30 s')));
        req.on('error', reject);
        if (token)
            token.on(() => req.destroy(new Cancelled()));
    });
}

async function getJson(url, token) {
    const res = await get(url, 'application/vnd.github+json', token);
    const chunks = [];
    for await (const c of res)
        chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** good-2026-12-18-10 after good-2026-12-18-9 */
function compareTags(a, b) {
    return a.localeCompare(b, 'en', { numeric: true });
}

/** Archive entries that would land outside the folder, or are links */
function badEntries(listing) {
    const bad = [];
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
async function removeWhenFree(dir) {
    for (let i = 0; i < 20; i++) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
            return;
        } catch {
            await new Promise(r => setTimeout(r, 100));
        }
    }
}

// latest: asked at most once per VS Code session
let latestThisSession = null;

class Releases {
    /** opts: {storage, repo, log(text), platform} */
    constructor(opts) {
        this.storage = opts.storage;
        this.repo = opts.repo || 'Arturlang/OpenDream';
        this.log = opts.log || (() => {});
        this.platform = opts.platform || process.platform;
    }

    static resetSession() {
        latestThisSession = null;
    }

    folder(tag) {
        return path.join(this.storage, tag);
    }

    /** Downloaded and complete: {tag, commit, folder} */
    local(tag) {
        const dir = this.folder(tag);
        try {
            const info = JSON.parse(fs.readFileSync(path.join(dir, 'opendream-release.json'), 'utf8'));
            return { tag: info.tag, commit: info.commit, folder: dir, downloaded: info.downloaded };
        } catch {
            return null;
        }
    }

    list() {
        let names = [];
        try { names = fs.readdirSync(this.storage); } catch { /* none yet */ }
        return names.filter(n => !n.startsWith('.')).map(n => this.local(n)).filter(Boolean)
            .sort((a, b) => compareTags(b.tag, a.tag));
    }

    remove(tag) {
        const dir = this.folder(tag);
        // A rename first: a folder half deleted is never taken for a release
        const gone = path.join(this.storage, `.delete-${tag}-${Date.now()}`);
        fs.renameSync(dir, gone);
        fs.rmSync(gone, { recursive: true, force: true });
    }

    unsupported() {
        if (this.platform === 'win32')
            return null;
        return `OpenDream releases have a Windows server only (no ${this.platform} server archive). Set "opendreamDebug.path" to an OpenDream build instead.`;
    }

    /** The tag a version means without the network: a tag, or for latest the newest downloaded */
    localTag(version) {
        if (version !== 'latest')
            return this.local(version) ? version : null;
        if (latestThisSession && this.local(latestThisSession))
            return latestThisSession;
        const all = this.list();
        return all.length ? all[0].tag : null;
    }

    /** The tag of a version: latest asks GitHub once per session, else the newest downloaded when offline */
    async resolveTag(version, token) {
        if (version !== 'latest')
            return version;
        if (latestThisSession)
            return latestThisSession;
        try {
            const list = await getJson(`${endpoint.api}/repos/${this.repo}/releases?per_page=20`, token);
            // GitHub lists the newest release first
            const tags = list.filter(r => !r.draft).map(r => r.tag_name);
            if (!tags.length)
                throw new Error(`${this.repo} has no releases`);
            latestThisSession = tags[0];
            return tags[0];
        } catch (e) {
            if (e.cancelled)
                throw e;
            const have = this.list();
            if (!have.length)
                throw new Error(`cannot ask GitHub for the newest release (${e.message}) and none is downloaded`);
            this.log(`[release] GitHub not reached (${e.message}): using ${have[0].tag}, the newest downloaded`);
            return have[0].tag;
        }
    }

    /**
     * The folder of a version, downloaded when not present. progress(text, fraction 0..1 or undefined).
     * Resolves {tag, commit, folder, downloaded: bool}.
     */
    async ensure(version, progress, token) {
        progress = progress || (() => {});
        token = token || new CancelToken();
        const why = this.unsupported();
        if (why)
            throw new Error(why);
        const tag = await this.resolveTag(version, token);
        const have = this.local(tag);
        if (have)
            return Object.assign(have, { downloaded: false });
        const release = await getJson(`${endpoint.api}/repos/${this.repo}/releases/tags/${encodeURIComponent(tag)}`, token)
            .catch(e => {
                if (e.status === 404)
                    throw new Error(`${this.repo} has no release "${tag}"`);
                throw e;
            });
        const assets = release.assets || [];
        const server = assets.find(a => /^OpenDream-server-[0-9a-f]+\.zip$/i.test(a.name));
        const client = assets.find(a => /^OpenDream-client-[0-9a-f]+\.zip$/i.test(a.name));
        if (!server || !client)
            throw new Error(`release ${tag} has no Windows server and client archives (${assets.map(a => a.name).join(', ') || 'no files'})`);
        const commit = /-([0-9a-f]+)\.zip$/i.exec(server.name)[1];
        fs.mkdirSync(this.storage, { recursive: true });
        const tmp = fs.mkdtempSync(path.join(this.storage, `.download-${tag}-`));
        try {
            const total = server.size + client.size;
            let done = 0;
            const files = {};
            for (const a of [server, client]) {
                const file = path.join(tmp, a.name);
                await this.download(a, file, token, n => {
                    done += n;
                    progress(`Downloading OpenDream ${tag}: ${Math.round(done / 1048576)} of ${Math.round(total / 1048576)} MB`, done / total);
                });
                files[a === server ? 'server' : 'client'] = file;
            }
            for (const part of ['server', 'client']) {
                progress(`Unpacking the OpenDream ${tag} ${part}`, undefined);
                await this.unpack(files[part], path.join(tmp, part), token);
                fs.unlinkSync(files[part]);
            }
            const info = { tag, commit, repository: this.repo, downloaded: new Date().toISOString() };
            fs.writeFileSync(path.join(tmp, 'opendream-release.json'), JSON.stringify(info, null, 2));
            token.check();
            // Complete: only now does the folder get the tag's name
            fs.renameSync(tmp, this.folder(tag));
            this.log(`[release] ${tag} (${commit}) downloaded to ${this.folder(tag)}`);
            return { tag, commit, folder: this.folder(tag), downloaded: true };
        } catch (e) {
            await removeWhenFree(tmp);
            throw token.cancelled ? new Cancelled() : e;
        }
    }

    /** One asset to file: a .part name, renamed when all of it is there and its size is the API's size */
    async download(asset, file, token, onBytes) {
        const part = file + '.part';
        const res = await get(asset.browser_download_url, 'application/octet-stream', token);
        let got = 0;
        await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(part);
            res.on('data', c => {
                got += c.length;
                onBytes(c.length);
            });
            res.on('error', reject);
            res.on('aborted', () => reject(new Error(`download of ${asset.name} broke off`)));
            out.on('error', reject);
            out.on('finish', resolve);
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

    tarExe() {
        // Windows 10+ has bsdtar, which reads zip; not the tar of Git or MSYS on PATH
        if (this.platform === 'win32')
            return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        return 'tar';
    }

    run(args, token) {
        return new Promise((resolve, reject) => {
            const child = cp.spawn(this.tarExe(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            let out = '';
            let err = '';
            child.stdout.on('data', d => { out += d; });
            child.stderr.on('data', d => { err += d; });
            token.on(() => child.kill());
            child.on('error', reject);
            child.on('exit', code => {
                if (token.cancelled)
                    reject(new Cancelled());
                else if (code !== 0)
                    reject(new Error(`tar failed (${code}): ${err.trim().split(/\r?\n/).slice(-2).join(' ')}`));
                else
                    resolve(out);
            });
        });
    }

    /** Unpack into dir; first the list of entries: none may point outside dir */
    async unpack(archive, dir, token) {
        const listing = (await this.run(['-tf', archive], token)).split(/\r?\n/);
        const bad = badEntries(listing);
        if (bad.length)
            throw new Error(`${path.basename(archive)} has entries outside its folder (${bad.slice(0, 3).join(', ')}); not unpacked`);
        fs.mkdirSync(dir, { recursive: true });
        await this.run(['-xf', archive, '-C', dir], token);
    }
}

module.exports = { Releases, CancelToken, setTestEndpoint, allowed, badEntries, compareTags, USER_AGENT };
