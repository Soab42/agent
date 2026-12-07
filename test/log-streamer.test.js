'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter, once } = require('node:events');
const { streamLogs } = require('../log-streamer');

/** Stream a site's PM2 log with a stub `pm2` that rejects unknown options, as PM2 7 does. */
async function streamPm2(t, script) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-logs-'));
    const oldPath = process.env.PATH;
    t.after(() => {
        process.env.PATH = oldPath;
        fs.rmSync(bin, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(bin, 'pm2'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${oldPath}`;

    const lines = [];
    const socket = Object.assign(new EventEmitter(), { emit: (ev, data) => lines.push({ ev, ...data }) });
    const proc = streamLogs({ site_id: 's1', payload: { site_name: 'app.test', port: 3001, source: 'pm2' } }, socket);
    await once(proc, 'close');
    return lines;
}

test('PM2 logs are requested with options PM2 accepts', async (t) => {
    const lines = await streamPm2(t, `
for a in "$@"; do case "$a" in
  --lines|--no-color|--raw|--nostream) ;;
  --*) echo "error: unknown option $a" >&2; exit 1 ;;
esac; done
echo "hello from $2"`);
    assert.deepEqual(lines, [{ ev: 'log:line', siteId: 's1', message: 'hello from app.test-3001', source: 'pm2' }]);
});

test('a failing log command shows its error in the same tab', async (t) => {
    const lines = await streamPm2(t, 'echo "first" >&2; echo "second" >&2; exit 1');
    assert.deepEqual(lines.map((l) => [l.source, l.message]), [['pm2', 'first'], ['pm2', 'second']]);
});
