'use strict';
// A minimal .tar.gz writer for the release tests
const zlib = require('zlib');

/** entries: [[name, content, mode], ...]; returns the archive as a Buffer */
function makeTarGz(entries) {
    const blocks = [];
    for (const [name, content, mode = 0o644] of entries) {
        const data = Buffer.from(content);
        const head = Buffer.alloc(512);
        const octal = (n, at, length) => head.write(n.toString(8).padStart(length - 1, '0'), at);
        head.write(name, 0);
        octal(mode, 100, 8);
        octal(0, 108, 8);
        octal(0, 116, 8);
        octal(data.length, 124, 12);
        octal(0, 136, 12);
        head.write('        ', 148);
        head.write(name.endsWith('/') ? '5' : '0', 156);
        head.write('ustar\x0000', 257);
        octal(head.reduce((a, b) => a + b, 0), 148, 7);
        blocks.push(head, data, Buffer.alloc((512 - data.length % 512) % 512));
    }
    return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

module.exports = { makeTarGz };
