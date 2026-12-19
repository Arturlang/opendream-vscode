'use strict';
// Hot reload of one session: a save compiles the game into a second json beside the running one and asks the
// server to load it ("hotreload" request, see README). No vscode import: tests drive it from plain node.
const fs = require('fs');
const path = require('path');
const { killTree, start } = require('./proc');

const STATES = {
    reading: 'Reading source',
    idle: 'Hot reload',
    reloading: 'Reloading',
    reboot: 'Reboot needed',
    rebuild: 'Rebuild needed',
    failed: 'Hot reload failed',
    off: 'Hot reload off',
};

// Files the compile reads. Other files under the game folder are resources (icons, sounds...).
const CODE = new Set(['.dm', '.dme', '.dmf', '.dmm', '.dmp', '.dms']);
const RESOURCE = new Set(['.dmi', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ogg', '.wav', '.mp3', '.mid', '.midi',
    '.xm', '.mod', '.s3m', '.it', '.ttf', '.css', '.html', '.htm']);

const DIAG = /^(Error|Warning) (OD\d+) at (.+):(\d+):(\d+): (.*)$/;

function inside(dir, file) {
    const rel = path.relative(dir, file);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

class HotReload {
    /**
     * opts: {compiler, compilerArgs, dme, json, request(command, args) -> Promise<{success, body, message}>,
     *        log(text), console(text), debounceMs, enabled}
     * Listeners: onState(state, text), onDiagnostics({compile, problems}), onResult(result)
     */
    constructor(opts) {
        this.opts = opts;
        this.dir = path.dirname(opts.dme);
        const base = path.basename(opts.json, path.extname(opts.json));
        this.reloadJson = path.join(this.dir, `${base}.hotreload.json`);
        this.state = opts.enabled === false ? 'off' : 'idle';
        this.compiler = null;     // the one compiler process, or null
        this.compileGen = 0;      // a newer save makes older compiles stale
        this.timer = null;
        this.codeDirty = false;
        this.resources = new Set();
        this.busy = false;        // a hotreload request is out
        this.noOutputOption = false;
        this.disposed = false;
        this.onState = () => {};
        this.onDiagnostics = () => {};
        this.onResult = () => {};
        this.reloads = 0;
    }

    setState(state) {
        this.state = state;
        this.onState(state, STATES[state]);
    }

    get enabled() {
        return this.state !== 'off';
    }

    setEnabled(on) {
        if (on === this.enabled)
            return;
        if (on && this.unsupported) {
            this.opts.console('This OpenDream version has no hot reload.');
            return;
        }
        if (!on) {
            this.cancel();
            this.setState('off');
        } else {
            this.setState('idle');
        }
    }

    /** A file was saved (or a resource changed on disk) */
    saved(file) {
        if (!this.enabled || this.disposed || !inside(this.dir, file))
            return false;
        const ext = path.extname(file).toLowerCase();
        if (file === this.reloadJson || file === this.opts.json || ext === '.json' || ext === '.rsc')
            return false;
        if (CODE.has(ext))
            this.codeDirty = true;
        else if (RESOURCE.has(ext))
            this.resources.add(file);
        else
            return false;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.run(), this.opts.debounceMs !== undefined ? this.opts.debounceMs : 300);
        return true;
    }

    async run() {
        this.timer = null;
        if (this.disposed || !this.enabled)
            return;
        if (this.busy) {
            // A request that is out is waited for
            this.again = true;
            return;
        }
        // A newer save cancels the compile that runs; the old process is gone before the new one starts
        const gen = ++this.compileGen;
        if (this.compiler)
            this.codeDirty = true;  // its work is lost with it
        await this.killCompiler();
        if (gen !== this.compileGen || this.disposed || !this.enabled)
            return;
        const resourcesOnly = !this.codeDirty;
        this.resources.clear();
        if (resourcesOnly) {
            // No code change: the json of the next boot is the newest good compile; sent again, the server reads
            // the saved resources again and changes no code
            try {
                fs.copyFileSync(this.opts.json, this.reloadJson);
            } catch (e) {
                this.opts.console(`Hot reload: cannot copy ${this.opts.json}: ${e.message}`);
                this.setState('failed');
                return;
            }
            await this.send();
            return;
        }
        this.codeDirty = false;
        this.setState('reading');
        const res = await this.compile();
        if (gen !== this.compileGen || this.disposed)
            return;  // cancelled by a newer save
        this.onDiagnostics({ compile: res.diagnostics, problems: null });
        if (!res.ok) {
            this.opts.console(`Hot reload: the compile failed (${res.diagnostics.filter(d => d.severity === 'error').length} errors); nothing was sent to the world.`);
            this.setState('failed');
            this.onResult({ applied: false, compileFailed: true, diagnostics: res.diagnostics });
            return;
        }
        await this.send();
    }

    /** The "hotreload" request; it also reads resources and the .dmf saved since the server read them */
    async send() {
        this.busy = true;
        this.setState('reloading');
        let r;
        try {
            r = await this.opts.request('hotreload', { json: this.reloadJson });
        } catch (e) {
            r = { success: false, message: String(e && e.message || e) };
        }
        this.busy = false;
        if (this.disposed)
            return;
        if (!r.success && /Unknown request/i.test(r.message || '')) {
            // An older OpenDream: said once, then hot reload stays off; F5 and breakpoints go on
            this.unsupported = true;
            this.opts.console('This OpenDream version has no hot reload: hot reload is off for this session.');
            this.setState('off');
            this.onResult({ applied: false, unsupported: true, counts: {}, problems: [] });
            return;
        }
        this.reloads++;
        const result = this.readResult(r);
        this.onDiagnostics({ compile: null, problems: result.problems });
        this.logResult(result);
        let state = 'idle';
        if (result.error)
            state = 'failed';
        else if (result.problems.some(p => p.needs === 'rebuild'))
            state = 'rebuild';
        else if (result.problems.length)
            state = 'reboot';
        this.setState(state);
        this.onResult(result);
        if (this.again) {
            this.again = false;
            this.run();
        }
    }

    readResult(r) {
        if (!r.success)
            return { applied: false, error: r.message || 'the server refused the request', counts: {}, problems: [] };
        const body = r.body || {};
        const problems = (body.problems || []).map(p => ({
            file: p.file || '',
            line: p.line || 0,
            message: p.message || '',
            needs: p.needs === 'rebuild' ? 'rebuild' : 'reboot',
        }));
        return { applied: !!body.applied, counts: body.counts || {}, problems, nextBoot: body.nextBoot, ms: body.ms };
    }

    logResult(result) {
        if (result.error) {
            this.opts.console(`Hot reload failed: ${result.error}`);
            return;
        }
        const counts = Object.entries(result.counts).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ');
        if (result.applied) {
            this.opts.console(`Hot reload ${this.reloads}: applied (${counts || 'no changes'}).`);
            return;
        }
        const needs = result.problems.some(p => p.needs === 'rebuild') ? 'a rebuild' : 'a reboot';
        this.opts.console(`Hot reload ${this.reloads}: not applied, needs ${needs} (${counts || 'no counts'}):`);
        for (const p of result.problems) {
            const where = p.file ? `${p.file}${p.line ? ':' + p.line : ''}: ` : '';
            this.opts.console(`  ${where}${p.message} [${p.needs}]`);
        }
    }

    /** Compile into reloadJson. Resolves {ok, diagnostics, output}. */
    compile() {
        return new Promise(resolve => {
            const dme = path.basename(this.opts.dme);
            const base = path.basename(this.opts.dme, path.extname(this.opts.dme));
            let wrapper;
            const staged = path.join(this.dir, `${base}.odhr.json`);
            // File and line of var declarations, so refused var changes get a marker on their line
            const args = this.noVarLocations ? [...this.opts.compilerArgs] : [...this.opts.compilerArgs, '--var-locations'];
            if (this.noOutputOption) {
                // DMCompiler without --output names the json after the first file: a wrapper .dme in the same folder
                wrapper = path.join(this.dir, `${base}.odhr.dme`);
                fs.writeFileSync(wrapper, `#include "${dme}"\n`);
                args.push(path.basename(wrapper));
            } else {
                args.push('--output', staged, dme);
            }
            try { fs.unlinkSync(staged); } catch { /* none */ }
            const lines = [];
            this.opts.log(`[hot reload] > ${this.opts.compiler} ${args.join(' ')}`);
            const child = start(this.opts.compiler, args, { cwd: this.dir, hidden: true, prefix: this.opts.compilerPrefix },
                line => lines.push(line));
            this.compiler = child;
            if (this.opts.onCompilerStart)
                this.opts.onCompilerStart(child.pid);
            let finished = false;
            const finish = code => {
                if (finished)
                    return;
                finished = true;
                if (this.compiler === child)
                    this.compiler = null;
                if (this.opts.onCompilerEnd)
                    this.opts.onCompilerEnd(child.pid);
                if (wrapper) {
                    try { fs.unlinkSync(wrapper); } catch { /* gone */ }
                }
                if (child.killedByUs) {
                    try { fs.unlinkSync(staged); } catch { /* none */ }
                    resolve({ ok: false, cancelled: true, diagnostics: [], output: lines });
                    return;
                }
                if (!this.noVarLocations && code !== 0 && lines.some(l => /Unknown arg 'var-locations'/.test(l))) {
                    this.opts.log('[hot reload] this DMCompiler has no --var-locations: var problems come with no line');
                    this.noVarLocations = true;
                    this.compile().then(resolve);
                    return;
                }
                if (!this.noOutputOption && code !== 0 && lines.some(l => /Unknown arg 'output'/.test(l))) {
                    this.opts.log('[hot reload] this DMCompiler has no --output: using a wrapper .dme');
                    this.noOutputOption = true;
                    this.compile().then(resolve);
                    return;
                }
                const diagnostics = this.parse(lines);
                let ok = code === 0 && fs.existsSync(staged);
                if (ok) {
                    try {
                        fs.renameSync(staged, this.reloadJson);
                    } catch (e) {
                        ok = false;
                        lines.push(`Cannot write ${this.reloadJson}: ${e.message}`);
                    }
                } else {
                    try { fs.unlinkSync(staged); } catch { /* none */ }
                }
                for (const l of lines)
                    this.opts.log(`[hot reload] ${l}`);
                resolve({ ok, diagnostics, output: lines });
            };
            child.on('error', e => { lines.push(String(e.message)); finish(-1); });
            child.on('exit', code => finish(code));
        });
    }

    parse(lines) {
        const out = [];
        for (const l of lines) {
            const m = DIAG.exec(l.trim());
            if (!m)
                continue;
            out.push({
                severity: m[1] === 'Error' ? 'error' : 'warning',
                code: m[2],
                file: path.resolve(this.dir, m[3]),
                line: parseInt(m[4], 10),
                column: parseInt(m[5], 10),
                message: m[6],
            });
        }
        return out;
    }

    /** Kill the compiler; resolves when its process has exited */
    killCompiler(sync) {
        const c = this.compiler;
        if (!c)
            return Promise.resolve();
        c.killedByUs = true;
        const gone = new Promise(resolve => {
            if (c.exitCode !== null || c.signalCode !== null)
                resolve();
            else
                c.once('exit', () => resolve());
        });
        killTree(c.pid, sync);
        return gone;
    }

    cancel(sync) {
        clearTimeout(this.timer);
        this.timer = null;
        this.codeDirty = false;
        this.resources.clear();
        this.compileGen++;
        return this.killCompiler(sync);
    }

    /** The world rebooted: what was held is in now */
    rebooted() {
        if (this.state === 'reboot') {
            this.onDiagnostics({ compile: null, problems: [] });
            this.setState('idle');
        }
    }

    dispose(sync) {
        this.disposed = true;
        this.cancel(sync);
        try { fs.unlinkSync(path.join(this.dir, `${path.basename(this.opts.dme, path.extname(this.opts.dme))}.odhr.dme`)); } catch { /* none */ }
    }
}

/**
 * Hot reload wired to an OdSession: requests go over its debugger connection, its guard holds the compiler,
 * breakpoints go again after a reload, and it ends with the session.
 * opts: as HotReload, without request; plus onResult etc. set on the returned object.
 */
function forSession(session, opts) {
    const hr = new HotReload(Object.assign({}, opts, {
        request: (command, args) => session.serverRequest(command, args),
        console: text => session.output(text, 'console'),
        log: opts.log || session.log,
        onCompilerStart: pid => session.guard.add(pid),
        onCompilerEnd: pid => session.guard.remove(pid),
    }));
    const afterResult = r => {
        if (r.applied)
            session.resendBreakpoints();
    };
    session.on('ready', body => {
        if (body && body.boot > 0)
            hr.rebooted();
    });
    session.on('ended', sync => hr.dispose(sync));
    hr.session = session;
    // The breakpoint resend is part of every result, whatever the caller sets later
    let userResult = () => {};
    Object.defineProperty(hr, 'onResult', {
        get: () => r => { afterResult(r); userResult(r); },
        set: f => { userResult = f || (() => {}); },
    });
    return hr;
}

module.exports = { HotReload, forSession, STATES, CODE, RESOURCE };
