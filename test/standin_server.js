'use strict';
// Stand-in for OpenDreamServer in the hot reload tests: speaks the server's side of the debugger protocol
// (README "Hot reload"), with no world. Started as the server is: node standin_server.js --cvar ... .
// Every request goes to standin_log.txt in the working folder (one JSON per line). The answer to "hotreload"
// comes from standin_reply.json there if present ({applied, counts, problems, delayMs}), else "applied".
const fs = require('fs');
const net = require('net');
const path = require('path');

const cvars = {};
for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--cvar') {
        const [k, ...v] = process.argv[i + 1].split('=');
        cvars[k] = v.join('=');
    }
}
const port = parseInt(cvars['opendream.debug_adapter_launched'] || '0', 10);
const logFile = path.resolve('standin_log.txt');
let boot = 0;
let json = cvars['opendream.json_path'] || '';
const COUNTS = { procs: 0, procsAdded: 0, procsRemoved: 0, verbs: 0, lines: 0, types: 0, vars: 0, defaults: 0, resources: 0, interface: 0 };

console.log('stand-in server');
if (!port) {
    console.log('Server Version 0 -> Ready');
    setInterval(() => {}, 1000);
} else {
    connect();
}

function connect() {
    const sock = net.connect(port, '127.0.0.1');
    let seq = 1;
    let buf = Buffer.alloc(0);
    let rebooting = false;
    const send = msg => {
        msg.seq = seq++;
        const body = Buffer.from(JSON.stringify(msg), 'utf8');
        sock.write(`Content-Length: ${body.length}\r\n\r\n`);
        sock.write(body);
    };
    const respond = (req, body, error) => send({ type: 'response', request_seq: req.seq, command: req.command, success: !error, message: error, body });
    const event = (name, body) => send({ type: 'event', event: name, body });

    sock.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
            const headEnd = buf.indexOf('\r\n\r\n');
            if (headEnd < 0)
                return;
            const len = parseInt(/Content-Length:\s*(\d+)/i.exec(buf.slice(0, headEnd).toString('ascii'))[1], 10);
            if (buf.length < headEnd + 4 + len)
                return;
            const req = JSON.parse(buf.slice(headEnd + 4, headEnd + 4 + len).toString('utf8'));
            buf = buf.slice(headEnd + 4 + len);
            handle(req);
        }
    });
    sock.on('close', () => {
        if (rebooting) {
            boot++;
            setTimeout(connect, 300);
        } else {
            process.exit(0);
        }
    });
    sock.on('error', () => {});

    function handle(req) {
        fs.appendFileSync(logFile, JSON.stringify({ boot, pid: process.pid, command: req.command, arguments: req.arguments }) + '\n');
        switch (req.command) {
            case 'initialize':
                respond(req, { supportsConfigurationDoneRequest: true, exceptionBreakpointFilters: [{ filter: 'runtimes', label: 'Runtime errors', default: true }] });
                event('initialized');
                break;
            case 'launch':
                json = (req.arguments && req.arguments.json_path) || json;
                respond(req);
                break;
            case 'setBreakpoints': {
                const bps = (req.arguments.breakpoints || []).map(b => ({ verified: true, line: b.line }));
                respond(req, { breakpoints: bps });
                break;
            }
            case 'configurationDone':
                respond(req);
                event('$opendream/ready', { gamePort: 1, boot, json });
                break;
            case 'threads':
                respond(req, { threads: [{ id: 1, name: 'main' }] });
                break;
            case 'hotreload':
            case 'hotReload': {
                let reply = { applied: true, counts: { procs: 1 }, problems: [] };
                try { reply = JSON.parse(fs.readFileSync('standin_reply.json', 'utf8')); } catch { /* default */ }
                if (reply.unknown) {
                    // An older OpenDream without hot reload
                    respond(req, undefined, `Unknown request "${req.command}"`);
                    break;
                }
                const exists = fs.existsSync(req.arguments.json);
                const body = {
                    applied: !!reply.applied && exists,
                    counts: Object.assign({}, COUNTS, reply.counts || {}),
                    problems: exists ? reply.problems || [] : [{ file: '', line: 0, message: 'no json', needs: 'rebuild' }],
                    nextBoot: json, ms: { read: 1, plan: 1, apply: 1 },
                };
                setTimeout(() => respond(req, body), reply.delayMs || 0);
                break;
            }
            case 'reboot':
                respond(req, {});
                rebooting = true;
                event('$opendream/rebooting', { reason: 0 });
                setTimeout(() => sock.end(), 50);
                break;
            case 'reconnectclients':
            case 'reconnectClients':
                respond(req, { clients: 0 });
                break;
            case 'crash':
                process.exit(req.arguments.code);
                break;
            case 'disconnect':
            case 'terminate':
                respond(req);
                setTimeout(() => process.exit(0), 50);
                break;
            case 'setExceptionBreakpoints':
            case 'setFunctionBreakpoints':
            case 'hotreloadresource':
            case 'hotreloadinterface':
            case 'pause':
            case 'continue':
                respond(req, {});
                break;
            default:
                respond(req, undefined, `Unknown request "${req.command}"`);
        }
    }
}
