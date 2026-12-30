'use strict';
// Stand-in for GitHub's release API and asset download on 127.0.0.1, for test/release_test.js.
// releases: { tag: { assets: { name: Buffer }, sizeLie: { name: n } } }, listed in that order. opts.latest: the tag marked latest.
// Asset links answer 302 to /assets/..., as github.com redirects to its asset host. slowAssets: chunks with pauses.
const http = require('http');

function start(releases, opts = {}) {
    const state = { requests: [], slow: false, server: null, port: 0, agents: [] };
    const server = http.createServer((req, res) => {
        state.requests.push({ url: req.url, ua: req.headers['user-agent'], auth: req.headers.authorization, accept: req.headers.accept });
        const base = `http://127.0.0.1:${state.port}`;
        const json = (code, body) => {
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(body));
        };
        const release = tag => ({
            tag_name: tag, draft: false, body: '',
            assets: Object.entries(releases[tag].assets).map(([name, data]) => ({
                name, size: data.length + ((releases[tag].sizeLie || {})[name] || 0),
                browser_download_url: `${base}/${opts.repo}/releases/download/${tag}/${name}`,
            })),
        });
        let m;
        if (req.url === `/repos/${opts.repo}/releases/latest`) {
            json(200, release(opts.latest));
        } else if (req.url.startsWith(`/repos/${opts.repo}/releases?`)) {
            json(200, Object.keys(releases).map(release));
        } else if ((m = new RegExp(`^/repos/${opts.repo}/releases/tags/([^/?]+)$`).exec(req.url))) {
            const tag = decodeURIComponent(m[1]);
            if (releases[tag])
                json(200, release(tag));
            else
                json(404, { message: 'Not Found' });
        } else if ((m = new RegExp(`^/${opts.repo}/releases/download/([^/]+)/([^/]+)$`).exec(req.url))) {
            res.writeHead(302, { Location: `${base}/assets/${m[1]}/${m[2]}` });
            res.end();
        } else if ((m = /^\/assets\/([^/]+)\/([^/]+)$/.exec(req.url))) {
            const data = releases[decodeURIComponent(m[1])] && releases[decodeURIComponent(m[1])].assets[decodeURIComponent(m[2])];
            if (!data) {
                res.writeHead(404);
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
            if (!state.slow) {
                res.end(data);
                return;
            }
            let at = 0;
            const step = () => {
                if (res.destroyed)
                    return;
                if (at >= data.length) {
                    res.end();
                    return;
                }
                res.write(data.subarray(at, at + 4096));
                at += 4096;
                setTimeout(step, 30);
            };
            step();
        } else {
            res.writeHead(404);
            res.end();
        }
    });
    state.server = server;
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
        state.port = server.address().port;
        state.close = () => new Promise(r => { server.closeAllConnections(); server.close(() => r()); });
        resolve(state);
    }));
}

module.exports = { start };
