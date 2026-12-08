'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter, once } = require('node:events');
const { streamLogs } = require('../log-streamer');

/** Stream a site's log with a stub for the command that follows it. */
async function stream(t, command, script, payload) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-logs-'));
    const oldPath = process.env.PATH;
    t.after(() => {
        process.env.PATH = oldPath;
        fs.rmSync(bin, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(bin, command), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${oldPath}`;

    const lines = [];
    const socket = Object.assign(new EventEmitter(), { emit: (ev, data) => lines.push({ ev, ...data }) });
    const proc = streamLogs({ site_id: 's1', payload: { site_name: 'app.test', port: 3001, ...payload } }, socket);
    await once(proc, 'close');
    return lines;
}

const streamPm2 = (t, script) => stream(t, 'pm2', script, { source: 'pm2' });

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

test('Nginx logs are read from the files the config of the site names', async (t) => {
    const { generateNginxConfig } = require('../nginx');
    const config = generateNginxConfig({ site_name: 'app.test', framework: 'NODEJS', port: 3001, domain: 'shop.example', base_path: '/srv/app' });
    for (const [source, directive] of [['nginx', 'access_log'], ['nginx-error', 'error_log']]) {
        const [{ message }] = await stream(t, 'tail', 'for last; do :; done; echo "$last"', { source, domain: 'shop.example' });
        assert.match(config, new RegExp(`${directive} ${message.replaceAll('.', '\\.')};`));
    }
});

test('asking again replaces the stream instead of adding one', async () => {
    const socket = new EventEmitter();
    const start = () => streamLogs({ site_id: 's2', payload: { site_name: 'no-such-site', source: 'nginx' } }, socket);
    const first = start();
    const second = start();
    await once(first, 'close');
    const third = start();
    await once(second, 'close');
    assert.equal(socket.listenerCount('disconnect'), 1);
    socket.emit('disconnect');
    await once(third, 'close');
    assert.equal(socket.listenerCount('disconnect'), 0);
});
