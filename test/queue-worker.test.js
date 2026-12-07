const test = require('node:test');
const assert = require('node:assert');
const { parseJlist } = require('../queue-worker');

test('skips the pm2 daemon banner, which also starts with "["', () => {
    const out = '[PM2] Spawning PM2 daemon with pm2_home=/home/proplay/.pm2\n[PM2] PM2 Successfully daemonized\n[{"name":"proplay-queue-a-1","pm2_env":{"status":"online"}}]\n';
    assert.deepStrictEqual(parseJlist(out).map((p) => p.name), ['proplay-queue-a-1']);
});

test('reads an empty list and plain output', () => {
    assert.deepStrictEqual(parseJlist('[PM2] Spawning PM2 daemon\n[]\n'), []);
    assert.deepStrictEqual(parseJlist('[{"name":"x"}]'), [{ name: 'x' }]);
    assert.deepStrictEqual(parseJlist(''), []);
});
