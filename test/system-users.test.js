'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { handleSystemUsers, parseKeys, otherLogins } = require('../system-users');

const BLOB = 'AAAAC3NzaC1lZDI1NTE5AAAAII+hqHsXWv/m/JkSZyNZSWym+dw2MGEiwsAocRsdtOMm';
const FINGERPRINT = 'SHA256:ABpPFYDI0OpcOVOEs2tZwN94o7mhY2rGBq68SUlQBFE';
const LINE = `ssh-ed25519 ${BLOB} me@laptop`;

test('reads keys like sshd does, and skips the rest', () => {
    const keys = parseKeys(`# comment\n\n${LINE}\nfrom="10.0.0.1",command="echo a b" ssh-ed25519 ${BLOB}\r\nnonsense\n`);
    assert.deepEqual(keys.map((k) => [k.fingerprint, k.comment, k.restricted]), [[FINGERPRINT, 'me@laptop', false], [FINGERPRINT, '', true]]);
    assert.equal(keys[0].type, 'ssh-ed25519');
});

test('names other accounts that can log in', () => {
    const passwd = ['root:x:0:0:root:/root:/bin/bash', 'daemon:x:1:1::/:/usr/sbin/nologin', 'ubuntu:x:1000:1000::/home/ubuntu:/bin/bash',
        'alice:x:1002:1002::/home/alice:/bin/bash', 'nobody:x:65534:65534::/:/usr/sbin/nologin', 'postgres:x:110:110::/:/bin/bash', ''].join('\n');
    assert.deepEqual(otherLogins(passwd, ['alice']), ['root', 'ubuntu']);
});

/** A stand-in for the helper that keeps the files in memory. */
function fakeHelper(files) {
    const calls = [];
    const run = async ([action, name], input) => {
        calls.push([action, name, input]);
        if (action === 'list') return Object.entries(files).map(([user, keys], i) => `${user}\t${1001 + i}\t${i ? 'managed' : 'agent'}\t${Buffer.from(keys).toString('base64')}\n`).join('');
        if (action === 'create') files[name] = '';
        if (action === 'key-add') files[name] += input;
        if (action === 'key-remove') files[name] = files[name].split('\n').filter((l) => `${l}\n` !== input).join('\n');
        return '';
    };
    const send = async (action, payload) => {
        let answer;
        await handleSystemUsers({ task_id: 't', action, payload }, { emit: (event, data) => (answer = data) }, run);
        return answer;
    };
    return { calls, send, files };
}

test('adds and removes a key, answering with the users as they are then', async () => {
    const h = fakeHelper({ proplay: '', alice: `from="10.0.0.1" ssh-ed25519 ${BLOB} old\n` });
    const added = await h.send('SYSTEM_USER_KEY_ADD', { name: 'proplay', publicKey: LINE, fingerprint: FINGERPRINT });
    assert.equal(added.data.users[0].keys[0].fingerprint, FINGERPRINT);
    assert.equal(added.data.users[0].keys[0].line, undefined);
    const again = await h.send('SYSTEM_USER_KEY_ADD', { name: 'proplay', publicKey: LINE, fingerprint: FINGERPRINT });
    assert.match(again.error, /already has this key/);

    await h.send('SYSTEM_USER_KEY_REMOVE', { name: 'alice', fingerprint: FINGERPRINT });
    assert.equal(h.files.alice, '');
    assert.equal(h.files.proplay, `${LINE}\n`);
});

test('passes on why the helper refused', async () => {
    let answer;
    const run = async () => { throw new Error("There is already a user 'bob' on this server."); };
    await handleSystemUsers({ task_id: 't', action: 'SYSTEM_USER_CREATE', payload: { name: 'bob' } }, { emit: (e, d) => (answer = d) }, run);
    assert.equal(answer.error, "There is already a user 'bob' on this server.");
    assert.equal(answer.data.needsReinstall, false);
});

test('only the helper is allowed to run as root, and the agent cannot rewrite it', () => {
    const script = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');
    assert.match(script, /Cmnd_Alias PROPLAY_USERS = \$USERS_HELPER\n/);
    assert.match(script, /sudo chown root:root "\$USERS_HELPER"/);
    assert.doesNotMatch(script, /Cmnd_Alias.*(useradd|usermod|userdel)/);
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'update.sh'), 'utf8'), /proplay-users/);
});

test('the helper lists the agent user before any user was created', (t) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-users-'));
    t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
    const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    stub('getent', `[ "$1" = passwd ] && echo "proplay:x:1001:1001::${bin}:/bin/bash" || exit 2`);
    stub('id', 'echo 1001');
    stub('runuser', 'shift 3; exec "$@"');
    const script = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');
    const helper = script.split("<<'PROPLAY_USERS'\n")[1].split('\nPROPLAY_USERS\n')[0].replace('export PATH=', `export PATH=${bin}:`);
    const list = () => spawnSync('bash', ['-c', helper, 'proplay-users', 'list'], { encoding: 'utf8', env: { PATH: process.env.PATH, SUDO_USER: 'proplay' } });
    assert.deepEqual([list().status, list().stdout], [0, 'proplay\t1001\tagent\t\n']);
    fs.mkdirSync(path.join(bin, '.ssh'));
    fs.writeFileSync(path.join(bin, '.ssh', 'authorized_keys'), `${LINE}\n`);
    assert.equal(Buffer.from(list().stdout.split('\t')[3], 'base64').toString(), `${LINE}\n`);
});
