const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A fake `sudo` on PATH: runs mv/rm/ln for real, fails `nginx -t` when any
// config contains "broken", and treats systemctl as a no-op.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nginxmgr-'));
const bin = path.join(root, 'bin');
const confDir = path.join(root, 'sites-enabled');
fs.mkdirSync(bin);
fs.mkdirSync(confDir);
fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh
if [ "$1" = nginx ]; then
  if grep -rq broken "${confDir}"; then echo "nginx: [emerg] unexpected end of file" >&2; exit 1; fi
  exit 0
fi
if [ "$1" = systemctl ]; then exit 0; fi
exec "$@"
`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.NGINX_CONF_DIR = confDir;
const { handleNginxSave, handleNginxUpdate } = require('../nginx-manager');

function save(site_name, content) {
    return new Promise((resolve) => {
        handleNginxSave({ task_id: 't', payload: { site_name, content } }, { emit: (_e, res) => resolve(res) });
    });
}

test('a config that fails nginx -t is rolled back to the previous one', async () => {
    const file = path.join(confDir, 'site.test.conf');
    fs.writeFileSync(file, 'server { listen 80; }\n');
    const res = await save('site.test', 'server { this is broken');
    assert.match(res.error, /unexpected end of file/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'server { listen 80; }\n');
});

test('a broken config for a site with no file leaves no file behind', async () => {
    const res = await save('new.test', 'broken');
    assert.ok(res.error);
    assert.strictEqual(fs.existsSync(path.join(confDir, 'new.test.conf')), false);
});

test('a valid config is saved', async () => {
    const res = await save('ok.test', 'server { listen 81; }\n');
    assert.strictEqual(res.success, true);
    assert.strictEqual(fs.readFileSync(path.join(confDir, 'ok.test.conf'), 'utf8'), 'server { listen 81; }\n');
});

function update(payload) {
    return new Promise((resolve) => {
        handleNginxUpdate({ task_id: 't', payload }, { emit: (_e, res) => resolve(res) });
    });
}

test('an update that fails nginx -t puts the previous config back', async () => {
    const file = path.join(confDir, 'shop.conf');
    fs.writeFileSync(file, 'server { listen 82; }\n');
    const res = await update({
        site_name: 'shop', domain: 'shop.test', framework: 'NEXTJS', port: 3000,
        redirects: [{ from: '/broken', to: '/new', type: 301 }],
    });
    assert.ok(res.error);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'server { listen 82; }\n');
});

test('an update that fails for a site with no config leaves no file behind', async () => {
    const res = await update({
        site_name: 'first', domain: 'first.test', framework: 'NEXTJS', port: 3000,
        redirects: [{ from: '/broken', to: '/new', type: 301 }],
    });
    assert.ok(res.error);
    assert.strictEqual(fs.existsSync(path.join(confDir, 'first.conf')), false);
});

test('an update keeps HTTPS, the folder and the redirects of a static site', async () => {
    const res = await update({
        site_name: 'docs', domain: 'docs.test', framework: 'STATIC', port: null,
        base_path: '/home/proplay/proplay/docs.test', ssl_enabled: true,
        redirects: [{ from: '^/old/?$', to: '/new', type: 301 }],
    });
    assert.strictEqual(res.success, true, res.error);
    const config = fs.readFileSync(path.join(confDir, 'docs.conf'), 'utf8');
    assert.match(config, /listen 443 ssl/);
    assert.match(config, /root \/home\/proplay\/proplay\/docs\.test\//);
    assert.match(config, /rewrite \^\/old\/\?\$ \/new permanent;/);
});
