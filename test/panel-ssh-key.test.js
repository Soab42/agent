'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { handlePanelSshKey } = require('../panel-ssh-key');

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAII+hqHsXWv/m/JkSZyNZSWym+dw2MGEiwsAocRsdtOMm proplay-team-149ef924';
const OTHER = 'ssh-rsa AAAAB3NzaC1yc2E= me@laptop';

function setup(t, existing) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-key-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const file = path.join(home, '.ssh', 'authorized_keys');
    if (existing !== undefined) {
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, existing);
    }
    const add = (publicKey) => {
        let answer;
        handlePanelSshKey({ task_id: 't', action: 'PANEL_SSH_KEY_ADD', payload: { publicKey } }, { emit: (_, data) => (answer = data) }, { username: 'ubuntu', homedir: home });
        return answer;
    };
    return { add, file };
}

test('creates the file with the permissions sshd wants, and adds the key once', (t) => {
    const { add, file } = setup(t);
    assert.deepEqual(add(KEY).data, { username: 'ubuntu', added: true });
    assert.deepEqual(add(KEY).data, { username: 'ubuntu', added: false });
    assert.equal(fs.readFileSync(file, 'utf8'), `${KEY}\n`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
});

test('keeps the keys that are there, also without a final newline', (t) => {
    const { add, file } = setup(t, OTHER);
    assert.equal(add(KEY).data.added, true);
    assert.equal(fs.readFileSync(file, 'utf8'), `${OTHER}\n${KEY}\n`);
});

test('a restricted copy of the key does not count', (t) => {
    const { add } = setup(t, `from="10.0.0.1" ${KEY}\n`);
    assert.equal(add(KEY).data.added, true);
});

test('refuses anything but one plain key', (t) => {
    const { add, file } = setup(t);
    for (const bad of [undefined, '', OTHER, `${KEY}\n${OTHER}`, `command="sh" ${KEY}`]) assert.match(add(bad).error, /not the key/);
    assert.equal(fs.existsSync(file), false);
});
