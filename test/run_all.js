'use strict';
// Runs the tests that need no real server. Arguments go to each test.
//   node test/run_all.js [--od <OpenDream build>]   (or OPENDREAM_PATH)
const cp = require('child_process');
const path = require('path');

const args = process.argv.slice(2);
const tests = ['release_test.js'];
if (args.includes('--od') || process.env.OPENDREAM_PATH)
    tests.push('activate_test.js', 'launch_test.js', 'hotreload_test.js', 'extension_test.js');
else
    console.log('Only running release_test.js. Give an OpenDream build with --od <folder> to run the others.');

let failed = 0;
for (const test of tests) {
    console.log(`\n${test}`);
    const r = cp.spawnSync(process.execPath, [path.join(__dirname, test), ...args], { stdio: 'inherit', windowsHide: true });
    if (r.status !== 0)
        failed++;
}
process.exit(failed ? 1 : 0);
