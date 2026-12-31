'use strict';
// Release download (src/release.ts and the extension's use of it) against a stand-in GitHub on 127.0.0.1
// (test/standin_github.js) with small made-up archives. No network, no VS Code.
//   node test/release_test.js [--scratch <dir>]
const fs = require('fs');
const path = require('path');
const t = require('./common');
const { makeZip } = require('./zipwriter');
const { makeTarGz } = require('./tarwriter');
const gh = require('./standin_github');
const rel = require('../out/release');
const paths = require('../out/paths');

const root = t.scratchDir('release');
const { check, finish } = t.makeChecker();
const REPO = 'tester/OpenDream';

function serverZip(extra = []) {
    return makeZip([
        ['OpenDreamServer.exe', 'server'], ['DMCompiler.exe', 'compiler'], ['README.txt', 'readme'],
        ['bin/Content.Server/server_config.toml', 'x'], ...extra,
    ]);
}
const clientZip = () => makeZip([['OpenDreamClient.exe', 'client'], ['bin/Content.Client/x.dll', 'x']]);
const big = Buffer.alloc(300 * 1024, 7);

const serverTar = () => makeTarGz([
    ['server-linux/', '', 0o755], ['server-linux/OpenDreamServer', 'server', 0o755], ['server-linux/DMCompiler', 'compiler', 0o755],
    ['server-linux/bin/Content.Server/server_config.toml', 'x'],
]);
const clientTar = () => makeTarGz([
    ['client-linux/', '', 0o755], ['client-linux/play.sh', 'x', 0o755], ['client-linux/bin/Content.Client/OpenDreamClient', 'client', 0o755],
]);

// Asset names as in the real releases. GitHub lists by date, so the first one needn't be the latest.
const RELEASES = {
    'v0.8.0': { assets: { 'OpenDream-server-windows-v0.8.0.zip': serverZip(), 'OpenDream-client-windows-v0.8.0.zip': clientZip(), 'OpenDream-client-linux-v0.8.0.tar.gz': clientTar() } },
    'v0.10.0': { assets: {
        'OpenDream-client-aaa111.zip': clientZip(), 'OpenDream-client-linux-aaa111.tar.gz': clientTar(),
        'OpenDream-server-aaa111.zip': serverZip(), 'OpenDream-server-linux-aaa111.tar.gz': serverTar(),
    } },
    'v0.9.0': { assets: { 'OpenDream-server-bbb222.zip': serverZip(), 'OpenDream-client-bbb222.zip': clientZip(), 'OpenDream-client-linux-bbb222.tar.gz': clientTar() } },
    slow: { assets: { 'OpenDream-server-ccc333.zip': serverZip([['big.bin', big]]), 'OpenDream-client-ccc333.zip': clientZip() } },
    wrongsize: { assets: { 'OpenDream-server-ddd444.zip': serverZip(), 'OpenDream-client-ddd444.zip': clientZip() }, sizeLie: { 'OpenDream-server-ddd444.zip': 5 } },
    evil: { assets: { 'OpenDream-server-eee555.zip': serverZip([['../../escaped.txt', 'gotcha'], ['bin/../../escaped2.txt', 'x']]), 'OpenDream-client-eee555.zip': clientZip() } },
};
const GITHUB = { repo: REPO, latest: 'v0.10.0' };

function leftovers(storage) {
    let names = [];
    try { names = fs.readdirSync(storage); } catch { /* none */ }
    return names.filter(n => n.startsWith('.'));
}

async function main() {
    const g = await gh.start(RELEASES, GITHUB);
    rel.setTestEndpoint(`http://127.0.0.1:${g.port}`, [`127.0.0.1:${g.port}`]);
    const storage = path.join(root, 'storage');
    fs.rmSync(storage, { recursive: true, force: true });
    const r = new rel.Releases({ storage, repo: REPO, platform: 'win32' });

    // Download a tag, unpack, and the folder is a release folder the extension runs
    const progress = [];
    const a = await r.ensure('v0.9.0', (text, f) => progress.push(f));
    const bins = paths.resolve(a.folder);
    check('download a tag: server, compiler, client in the release layout', a.isNew && a.commit === 'bbb222'
        && bins.server === path.join(a.folder, 'server', 'OpenDreamServer.exe') && bins.compiler === path.join(a.folder, 'server', 'DMCompiler.exe')
        && bins.client === path.join(a.folder, 'client', 'OpenDreamClient.exe'), JSON.stringify(bins));
    check('download: progress reported up to all of it', progress.some(f => f === 1));
    check('download: nothing temporary left, no archive kept', leftovers(storage).length === 0
        && !fs.readdirSync(a.folder).some(n => /\.zip|\.part/.test(n)), fs.readdirSync(a.folder).join(' '));
    const reqs = g.requests.slice();
    check('requests: generic User-Agent, no token', reqs.every(q => q.ua === rel.USER_AGENT && !q.auth), JSON.stringify(reqs[0]));
    check('requests: the asset link redirect followed', reqs.some(q => q.url.startsWith('/assets/')));

    // Present: no request at all (a pinned tag works offline)
    const n = g.requests.length;
    const again = await r.ensure('v0.9.0');
    check('already downloaded: no request', !again.isNew && g.requests.length === n);

    // latest: the release GitHub marks as latest, asked once per session
    const l = await r.ensure('latest');
    check('latest: the release GitHub marks as latest, not the first in its list', l.tag === 'v0.10.0' && l.commit === 'aaa111', l.tag);
    const m = g.requests.length;
    const l2 = await r.ensure('latest');
    check('latest: asked once per session', l2.tag === l.tag && g.requests.length === m);
    check('local list, newest first', r.list().map(x => x.tag).join(',') === 'v0.10.0,v0.9.0');

    const tags = ['v0.9.0', 'v1.0.0', 'good-2026-12-18-3', 'v0.10.0', 'v0.10.0-rc1', 'v0.9.1'];
    check('tags sort by version', tags.sort(rel.compareTags).join(' ') === 'good-2026-12-18-3 v0.9.0 v0.9.1 v0.10.0-rc1 v0.10.0 v1.0.0', tags.join(' '));

    // Offline: latest falls back to the newest downloaded
    await g.close();
    rel.Releases.resetSession();
    const logs = [];
    const r2 = new rel.Releases({ storage, repo: REPO, platform: 'win32', log: s => logs.push(s) });
    const off = await r2.ensure('latest');
    check('offline: latest is the newest downloaded', off.tag === 'v0.10.0' && !off.isNew && logs.some(s => /Couldn't reach GitHub/.test(s)), logs.join(' | '));
    let offErr = null;
    await r2.ensure('slow').catch(e => { offErr = e; });
    check('offline: a tag not downloaded fails and says why', offErr && /ECONNREFUSED|ECONNRESET|hang up|connect|answer/i.test(offErr.message), offErr && offErr.message);
    check('offline: nothing left after the failure', leftovers(storage).length === 0);

    const g2 = await gh.start(RELEASES, GITHUB);
    rel.setTestEndpoint(`http://127.0.0.1:${g2.port}`, [`127.0.0.1:${g2.port}`]);

    // Cancel during the download: nothing left, the tag is not there
    g2.slow = true;
    const token = new rel.CancelToken();
    let cancelErr = null;
    let gotBytes = false;
    await r.ensure('slow', (text, f) => {
        if (f > 0 && !gotBytes) {
            gotBytes = true;
            setTimeout(() => token.cancel(), 50);
        }
    }, token).catch(e => { cancelErr = e; });
    check('cancel mid-download: cancelled, no folder, nothing temporary', cancelErr instanceof rel.Cancelled && !r.local('slow')
        && await t.until(() => leftovers(storage).length === 0, 3000), `${cancelErr && cancelErr.message} ${leftovers(storage)}`);
    g2.slow = false;

    // A size that is not the API's: refused, nothing kept
    let sizeErr = null;
    await r.ensure('wrongsize').catch(e => { sizeErr = e; });
    check('wrong size: refused with the sizes', sizeErr && /is \d+ bytes instead of \d+/.test(sizeErr.message) && !r.local('wrongsize') && leftovers(storage).length === 0,
        sizeErr && sizeErr.message);

    // An entry with .. in its path: not unpacked, nothing written outside
    let evilErr = null;
    await r.ensure('evil').catch(e => { evilErr = e; });
    check('archive entry with ..: refused, nothing written outside', evilErr && /land outside its folder/.test(evilErr.message)
        && !fs.existsSync(path.join(root, 'escaped.txt')) && !fs.existsSync(path.join(storage, 'escaped.txt'))
        && !fs.existsSync(path.join(root, 'escaped2.txt')) && !r.local('evil') && leftovers(storage).length === 0, evilErr && evilErr.message);
    check('bad entry names found', rel.badEntries(['ok/a.txt', '../x', 'a/../../b', '/etc/passwd', 'C:/x', 'a\\..\\b']).length === 5);

    // A missing tag
    let missErr = null;
    await r.ensure('v9.9.9').catch(e => { missErr = e; });
    check('missing tag: says so', missErr && /has no release called v9.9.9/.test(missErr.message), missErr && missErr.message);

    // Older releases have the tag in the archive names
    const old = await r.ensure('v0.8.0');
    check('archives named after the tag', old.isNew && !!paths.resolve(old.folder).client, JSON.stringify(old));
    r.remove('v0.8.0');

    // Linux: the .tar.gz pair, without the folder each has at its top
    const linux = new rel.Releases({ storage: path.join(root, 'storage-linux'), repo: REPO, platform: 'linux' });
    let lin = null;
    let linErr = null;
    await linux.ensure('v0.10.0').then(x => { lin = x; }, e => { linErr = e; });
    const lb = lin && paths.resolve(lin.folder, 'linux');
    check('Linux: server and client archives of Linux', lb && lin.commit === 'aaa111'
        && lb.server === path.join(lin.folder, 'server', 'OpenDreamServer') && lb.compiler === path.join(lin.folder, 'server', 'DMCompiler')
        && lb.client === path.join(lin.folder, 'client', 'bin', 'Content.Client', 'OpenDreamClient'), linErr ? linErr.message : JSON.stringify(lb));
    linErr = null;
    await linux.ensure('v0.9.0').catch(e => { linErr = e; });
    check('Linux: a release with no Linux server says so', linErr && /v0.9.0 has no Linux server/.test(linErr.message), linErr && linErr.message);

    // macOS has no archives: said without a request
    const k = g2.requests.length;
    let macErr = null;
    await new rel.Releases({ storage, repo: REPO, platform: 'darwin' }).ensure('v0.10.0').catch(e => { macErr = e; });
    check('macOS: not supported, no request', macErr && /only for Windows and Linux/.test(macErr.message) && g2.requests.length === k,
        macErr && macErr.message);

    // Only GitHub hosts outside tests
    rel.setTestEndpoint(null);
    check('hosts: only https GitHub', rel.allowed('https://api.github.com/repos/x') && rel.allowed('https://github.com/a/b/releases/download/t/f.zip')
        && rel.allowed('https://objects.githubusercontent.com/x') && rel.allowed('https://release-assets.githubusercontent.com/x')
        && !rel.allowed('http://github.com/x') && !rel.allowed('https://evil.example.com/x') && !rel.allowed('https://github.com.evil.example/x')
        && !rel.allowed(`http://127.0.0.1:${g2.port}/x`));
    rel.setTestEndpoint(`http://127.0.0.1:${g2.port}`, [`127.0.0.1:${g2.port}`]);

    // Delete a version
    r.remove('v0.9.0');
    check('delete a downloaded version', !r.local('v0.9.0') && leftovers(storage).length === 0 && r.list().length === 1);

    // The extension: F5 with a version downloads it (progress notification) and runs from it; the command
    // lists and deletes
    {
        const { makeStub } = require('./vscode_stub');
        const game = path.join(root, 'game');
        fs.mkdirSync(game, { recursive: true });
        fs.copyFileSync(path.join(__dirname, 'world', 'game.dme'), path.join(game, 'game.dme'));
        fs.writeFileSync(path.join(game, 'game.json'), '{}');
        const conf = {
            path: '', version: 'v0.9.0', releaseRepository: REPO, dme: '', compilerArgs: [], serverPort: 25566, startClient: false,
            clientCount: 0, serverCvars: [], clientCvars: [], breakOnRuntime: false, endWhenClientsClose: true, notifications: {},
        };
        const { rec } = makeStub(game, conf);
        rel.Releases.resetSession();
        const ext = require('../out/extension.js');
        const extStorage = path.join(root, 'ext-storage');
        ext.activate({ subscriptions: [], globalStorageUri: { fsPath: extStorage } });
        const cfg = await rec.provider.resolveDebugConfiguration(undefined, { compile: false });
        const out = await rec.provider.resolveDebugConfigurationWithSubstitutedVariables(undefined, cfg);
        check('F5 with a version: downloaded with a progress notification, runs from it',
            out && out.__odRoot === path.join(extStorage, 'releases', 'v0.9.0') && out.__odRelease.commit === 'bbb222'
            && rec.progress.length > 0, JSON.stringify(out && out.__odRelease));
        const desc = rec.factory.createDebugAdapterDescriptor({ id: 'r1', configuration: out });
        const said = [];
        desc.adapter.onDidSendMessage(msg => { if (msg.event === 'output') said.push(msg.body.output); });
        check('the version running is named (status bar)', /v0.9.0 \(bbb222\)/.test(rec.items.find(i => i.command === 'opendreamDebug.showWorldActions').tooltip));
        desc.adapter.dispose();
        conf.version = 'slow';
        g2.slow = true;
        rec.cancelOnProgress = true;
        const cfg2 = await rec.provider.resolveDebugConfiguration(undefined, { compile: false });
        const out2 = await rec.provider.resolveDebugConfigurationWithSubstitutedVariables(undefined, cfg2);
        g2.slow = false;
        const msg = rec.messages.find(x => x.kind === 'info');
        check('F5, cancel in the notification: no launch, says it was cancelled', out2 === undefined && msg && /download was cancelled/.test(msg.text),
            msg && msg.text);
        rec.answers.push('v0.9.0');
        await rec.commands['opendreamDebug.manageReleases']();
        check('delete command removes the picked version', !fs.existsSync(path.join(extStorage, 'releases', 'v0.9.0')));
        ext.deactivate();
    }

    await g2.close();
    finish();
}

main().catch(e => { console.error('FAIL', e.stack || e.message); process.exit(1); });
