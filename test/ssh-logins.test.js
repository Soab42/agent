'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { LoginWatcher, parseLogin, checkAccess } = require('../ssh-logins');

const KEY_LOGIN = 'Accepted publickey for tester from 172.17.0.1 port 43524 ssh2: ED25519 SHA256:ABpPFYDI0OpcOVOEs2tZwN94o7mhY2rGBq68SUlQBFE';
const record = (MESSAGE, n = 1) => ({ MESSAGE, __CURSOR: `c${n}`, __REALTIME_TIMESTAMP: String(1796643315894107 + n) });

test('reads a login from an sshd journal entry', () => {
    assert.deepEqual(parseLogin(record(KEY_LOGIN, 0)), {
        cursor: 'c0', at: '2026-12-07T11:35:15.894Z', method: 'publickey', user: 'tester', ip: '172.17.0.1', port: 43524,
        keyType: 'ED25519', fingerprint: 'SHA256:ABpPFYDI0OpcOVOEs2tZwN94o7mhY2rGBq68SUlQBFE',
    });
    const password = parseLogin(record('Accepted password for root from 2001:db8::7 port 22022 ssh2'));
    assert.equal(password.ip, '2001:db8::7');
    assert.equal(password.fingerprint, null);
    assert.equal(parseLogin(record([...Buffer.from(KEY_LOGIN)])).user, 'tester');
    const cert = parseLogin(record('Accepted publickey for deploy from 10.0.0.2 port 5 ssh2: ED25519-CERT SHA256:abc ID me (serial 0) CA ED25519 SHA256:def'));
    assert.equal(cert.fingerprint, 'SHA256:abc');
});

test('ignores everything else sshd writes', () => {
    for (const message of [
        'Invalid user nobodyx from 172.17.0.1 port 43532',
        'Failed password for root from 1.2.3.4 port 5 ssh2',
        'Invalid user Accepted password for root from 1.2.3.4 port 5 ssh2',
        'pam_unix(sshd:session): session opened for user tester(uid=1001) by tester(uid=0)',
        null,
    ]) assert.equal(parseLogin(record(message)), null);
});

function setup(t, { reply = () => ({ ok: true }) } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-ssh-'));
    const statePath = path.join(dir, '.proplay', 'ssh-logins.json');
    const sent = [];
    const spawned = [];
    const socket = {
        connected: true,
        timeout: () => ({
            emit: (event, login, done) => {
                sent.push(login.cursor);
                const answer = reply(login);
                setImmediate(() => (answer ? done(null, answer) : done(new Error('timeout'))));
            },
        }),
    };
    const spawnJournal = (args) => {
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), args, kill() { this.stdout.end(); } });
        spawned.push(child);
        return child;
    };
    const make = () => new LoginWatcher({ socket, statePath, spawnJournal, retryMs: 5, restartMs: 5 });
    const watcher = make();
    t.after(() => {
        watcher.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const write = (...records) => records.forEach((r) => spawned.at(-1).stdout.write(`${JSON.stringify(r)}\n`));
    return { watcher, make, socket, sent, spawned, statePath, write, state: () => JSON.parse(fs.readFileSync(statePath, 'utf8')) };
}

async function until(condition) {
    for (let i = 0; i < 400; i++) {
        if (condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail('timed out waiting');
}

test('starts from now, reports logins only, and remembers the position', async (t) => {
    const s = setup(t);
    s.watcher.start('w1');
    s.watcher.start('w1'); // every reconnect asks again
    assert.equal(s.spawned.length, 1);
    assert.ok(s.spawned[0].args.some((a) => a.startsWith('--since=@')));
    assert.ok(s.state().since > 0);
    s.write(record('Server listening on :: port 22.', 1), record(KEY_LOGIN, 2));
    await until(() => s.state().cursor === 'c2');
    assert.deepEqual(s.sent, ['c2']);
});

test('continues after the last reported login when the agent restarts', async (t) => {
    const s = setup(t);
    s.watcher.start('w1');
    s.write(record(KEY_LOGIN, 4));
    await until(() => s.state().cursor === 'c4');
    const next = s.make();
    next.start('w1');
    t.after(() => next.stop());
    assert.ok(s.spawned[1].args.includes('--after-cursor=c4'));
});

test('keeps trying until the control plane has stored the login', async (t) => {
    let tries = 0;
    const s = setup(t, { reply: () => (++tries < 3 ? null : { ok: true }) });
    s.watcher.start('w1');
    s.write(record(KEY_LOGIN, 1), record(KEY_LOGIN, 2));
    await until(() => s.state().cursor === 'c2');
    assert.deepEqual(s.sent, ['c1', 'c1', 'c1', 'c2']);
});

test('holds logins while disconnected', async (t) => {
    const s = setup(t);
    s.socket.connected = false;
    s.watcher.start('w1');
    s.write(record(KEY_LOGIN, 1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(s.sent, []);
    assert.equal(s.state().cursor, undefined);
    s.socket.connected = true;
    await until(() => s.sent.length === 1);
});

test('falls back to the time when the saved position is gone from the journal', async (t) => {
    const s = setup(t);
    s.watcher.start('w1');
    s.write(record(KEY_LOGIN, 1));
    await until(() => s.state().cursor === 'c1');
    s.spawned[0].stdout.end();
    await until(() => s.spawned.length === 2);
    assert.ok(s.spawned[1].args.includes('--after-cursor=c1'));
    s.spawned[1].stdout.end();
    await until(() => s.spawned.length === 3);
    assert.ok(s.spawned[2].args.includes('--since=@1796643315'));
});

test('starts afresh when it was switched off and on while the agent was away', async (t) => {
    const s = setup(t);
    s.watcher.start('w1');
    s.write(record(KEY_LOGIN, 1));
    await until(() => s.state().cursor === 'c1');
    s.watcher.start('w2');
    assert.equal(s.spawned.length, 2);
    assert.ok(s.spawned[1].args.some((a) => a.startsWith('--since=@')));
    assert.equal(s.state().cursor, undefined);
    s.write(record(KEY_LOGIN, 2));
    await until(() => s.state().cursor === 'c2');
});

test('forgets the position when switched off', async (t) => {
    const s = setup(t);
    s.watcher.start('w1');
    s.watcher.stop();
    assert.equal(fs.existsSync(s.statePath), false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(s.spawned.length, 1);
});

test('says what to do when the journal cannot be read', async () => {
    await checkAccess((cmd, args, opts, done) => done(null, '{"MESSAGE":"Started"}\n'));
    // Exit 0 with nothing: only the agent user's own entries were visible.
    await assert.rejects(checkAccess((cmd, args, opts, done) => done(null, '')), /Reinstall the agent/);
    await assert.rejects(checkAccess((cmd, args, opts, done) => done(Object.assign(new Error('x'), { code: 'ENOENT' }), '')), /no systemd journal/);
});
