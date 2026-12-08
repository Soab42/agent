const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A fake `sudo`, as in nginx-manager.test.js: files are really moved, and
// `nginx -t` fails when an enabled config says "broken" or needs a missing one.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vhosts-'));
const bin = path.join(root, 'bin');
const available = path.join(root, 'sites-available');
const enabled = path.join(root, 'sites-enabled');
for (const dir of [bin, available, enabled]) fs.mkdirSync(dir);
const failing = path.join(root, 'fail');
fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh
if [ "$1" = nginx ]; then
  if [ -e "${failing}" ]; then echo "nginx: [emerg] no" >&2; exit 1; fi
  exit 0
fi
if [ "$1" = systemctl ]; then exit 0; fi
exec "$@"
`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.NGINX_ROOT = root;
process.env.NGINX_CONF_DIR = enabled;
const { handleVhost } = require('../vhost-manager');
const { handleNginxSave } = require('../nginx-manager');

const ask = (action, payload) => new Promise((resolve) => handleVhost({ task_id: 't', action, payload }, { emit: (_e, res) => resolve(res) }));
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const has = (dir, name) => fs.existsSync(path.join(dir, name));
function linked(name, text = 'server { listen 80; }\n') {
    fs.writeFileSync(path.join(available, name), text);
    fs.symlinkSync(path.join(available, name), path.join(enabled, name));
}
async function whileNginxFails(work) {
    fs.writeFileSync(failing, '');
    try { return await work(); } finally { fs.rmSync(failing); }
}

test('disabling a config that only exists in sites-enabled keeps it', async () => {
    fs.writeFileSync(path.join(enabled, 'only.conf'), 'server { listen 81; }\n');
    assert.strictEqual((await ask('NGINX_VHOST_DISABLE', { file_name: 'only.conf' })).error, null);
    assert.ok(!has(enabled, 'only.conf'));
    assert.strictEqual(read(available, 'only.conf'), 'server { listen 81; }\n');
    await ask('NGINX_VHOST_ENABLE', { file_name: 'only.conf' });
    assert.strictEqual(read(enabled, 'only.conf'), 'server { listen 81; }\n');
});

test('a delete or a disable that fails leaves the site on', async () => {
    linked('a.conf');
    for (const action of ['NGINX_VHOST_DELETE', 'NGINX_VHOST_DISABLE']) {
        assert.ok((await whileNginxFails(() => ask(action, { file_name: 'a.conf' }))).error);
        assert.strictEqual(read(enabled, 'a.conf'), 'server { listen 80; }\n');
    }
});

test('the file nginx uses is shown and saved, not a stale copy', async () => {
    fs.writeFileSync(path.join(available, 'b.conf'), 'server { server_name old.test; }\n');
    fs.writeFileSync(path.join(enabled, 'b.conf'), 'server { server_name new.test; }\n');
    assert.match((await ask('NGINX_VHOST_GET', { file_name: 'b.conf' })).data.content, /new\.test/);
    const list = (await ask('NGINX_VHOST_LIST', {})).data.vhosts.filter((v) => v.fileName === 'b.conf');
    assert.deepStrictEqual(list.map((v) => v.serverNames), [['new.test']]);
    await ask('NGINX_VHOST_SAVE', { file_name: 'b.conf', content: 'server { server_name newer.test; }\n' });
    assert.match(read(enabled, 'b.conf'), /newer\.test/);
    // Enabling it again must not put the stale copy in its place.
    await ask('NGINX_VHOST_ENABLE', { file_name: 'b.conf' });
    assert.match(read(enabled, 'b.conf'), /newer\.test/);
});

test('saving the config of a site keeps the link', async () => {
    linked('c.conf');
    await new Promise((resolve) => handleNginxSave({ task_id: 't', payload: { site_name: 'c', content: 'server { listen 83; }\n' } }, { emit: (_e, res) => resolve(res) }));
    assert.ok(fs.lstatSync(path.join(enabled, 'c.conf')).isSymbolicLink());
    assert.strictEqual(read(available, 'c.conf'), 'server { listen 83; }\n');
});
