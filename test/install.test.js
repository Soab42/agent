'use strict';

// Runs the download section of install.sh for real, with /opt/proplay-agent
// pointed at a temp folder and sudo, chown, git and npm replaced by stubs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');

function setup(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-install-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const start = script.indexOf('# 2. Download the agent');
    const end = script.indexOf('# PM2 hosts the sites');
    assert.ok(start > 0 && end > start, 'install.sh section markers moved');
    const agentDir = path.join(root, 'proplay-agent');
    const section = script.slice(start, end).replaceAll('/opt/proplay-agent', agentDir);

    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    stub('sudo', 'exec "$@"');
    stub('chown', 'exit 0');
    // Like the real one, refuses a non-empty destination.
    stub('git', `[ -z "$FAIL_GIT" ] || exit 128
[ -z "$(ls -A .)" ] || { echo "destination path '.' already exists and is not an empty directory" >&2; exit 128; }
mkdir .git; echo new > index.js; echo x > .env.example; echo x > .gitignore; echo x > update.sh`);
    stub('npm', '[ -z "$FAIL_NPM" ] || exit 1; mkdir node_modules');

    const run = (env = {}) => spawnSync('bash', ['-c', `main() {\nset -e\n${section}\n}\nmain`], {
        encoding: 'utf8',
        env: {
            ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENT_USER: 'proplay', GIT_TOKEN: '',
            CONTROL_PLANE: 'https://panel.example.com', TOKEN: 'tok', ENCRYPTION_KEY: 'key', ...env,
        },
    });
    const installOld = () => {
        fs.mkdirSync(path.join(agentDir, '.git'), { recursive: true });
        for (const f of ['index.js', '.env', '.env.example', '.leftover']) fs.writeFileSync(path.join(agentDir, f), 'old');
    };
    const read = (f) => fs.readFileSync(path.join(agentDir, f), 'utf8');
    const leftovers = () => fs.readdirSync(root).filter((f) => !['bin', 'proplay-agent'].includes(f));
    return { agentDir, run, installOld, read, leftovers };
}

function assertInstalled({ agentDir, read, leftovers }) {
    assert.equal(read('index.js'), 'new\n');
    assert.equal(read('.env'), 'CONTROL_PLANE_URL=https://panel.example.com\nAGENT_TOKEN=tok\nENCRYPTION_KEY=key\n');
    assert.equal(fs.statSync(path.join(agentDir, '.env')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(agentDir).mode & 0o777, 0o755);
    assert.ok(fs.existsSync(path.join(agentDir, 'node_modules')));
    assert.deepEqual(leftovers(), []);
}

test('installs on a server without an agent', (t) => {
    const s = setup(t);
    const res = s.run();
    assert.equal(res.status, 0, res.stderr);
    assertInstalled(s);
});

test('replaces an installed agent, dotfiles included', (t) => {
    const s = setup(t);
    s.installOld();
    const res = s.run();
    assert.equal(res.status, 0, res.stderr);
    assertInstalled(s);
    assert.ok(!fs.existsSync(path.join(s.agentDir, '.leftover')));
});

for (const [what, env] of [['the download', { FAIL_GIT: '1' }], ['npm install', { FAIL_NPM: '1' }]]) {
    test(`keeps the installed agent when ${what} fails`, (t) => {
        const s = setup(t);
        s.installOld();
        assert.notEqual(s.run(env).status, 0);
        assert.equal(s.read('index.js'), 'old');
        assert.equal(s.read('.env'), 'old');
        assert.ok(fs.existsSync(path.join(s.agentDir, '.git')));
        assert.deepEqual(s.leftovers(), []);
    });
}
