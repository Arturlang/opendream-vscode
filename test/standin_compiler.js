'use strict';
// Stand-in for DMCompiler in the hot reload tests: slow on purpose (STANDIN_COMPILE_MS, default 1500), so a
// test can save during a compile. Each run leaves its PID in compilers/ in the working folder while it runs.
// A line with "#test_error" in a .dm file gives an error at that line, in DMCompiler's format.
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
// STANDIN_UNKNOWN=output,var-locations: options this "older compiler" does not know, as DMCompiler says it
for (const name of (process.env.STANDIN_UNKNOWN || '').split(',').filter(Boolean)) {
    if (args.includes('--' + name)) {
        console.log(`Unknown arg '${name}'`);
        process.exit(1);
    }
}
const oi = args.indexOf('--output');
const dme = args.filter(a => /\.dme$/i.test(a)).pop();
const out = oi >= 0 ? args[oi + 1] : dme.replace(/\.dme$/i, '.json');
fs.mkdirSync('compilers', { recursive: true });
const pidFile = path.join('compilers', String(process.pid));
fs.writeFileSync(pidFile, '');

setTimeout(() => {
    let failed = false;
    for (const f of fs.readdirSync('.').filter(n => n.endsWith('.dm'))) {
        fs.readFileSync(f, 'utf8').split(/\r?\n/).forEach((l, i) => {
            if (l.includes('#test_error')) {
                console.log(`Error OD0001 at ${f}:${i + 1}:1: test error`);
                failed = true;
            }
        });
    }
    if (!failed)
        fs.writeFileSync(out, JSON.stringify({ stand_in: true, args }));
    fs.unlinkSync(pidFile);
    process.exit(failed ? 1 : 0);
}, parseInt(process.env.STANDIN_COMPILE_MS || '1500', 10));
