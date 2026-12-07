const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { mysqlConnectionOptions } = require('../mysql-connect');

test('uses the local socket for local hosts when one exists', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysqlsock-'));
    const sock = path.join(dir, 'mysqld.sock');
    const server = net.createServer().listen(sock);
    await new Promise((r) => server.once('listening', r));
    try {
        for (const host of ['localhost', '127.0.0.1', '::1', '', undefined, ' LOCALHOST ']) {
            const o = mysqlConnectionOptions({ host, port: 3306, user: 'u', password: 'p' }, [path.join(dir, 'missing.sock'), sock]);
            assert.strictEqual(o.socketPath, sock, `host ${JSON.stringify(host)}`);
            assert.strictEqual(o.host, undefined);
            assert.strictEqual(o.user, 'u');
        }
    } finally {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('falls back to TCP when there is no local socket', () => {
    const o = mysqlConnectionOptions({ host: '127.0.0.1', port: '3307', user: 'u' }, ['/nonexistent/mysqld.sock']);
    assert.deepStrictEqual({ host: o.host, port: o.port, socketPath: o.socketPath }, { host: '127.0.0.1', port: 3307, socketPath: undefined });
});

test('never uses the socket for a remote host', () => {
    const o = mysqlConnectionOptions({ host: 'db.internal', port: 3306 }, ['/nonexistent']);
    assert.strictEqual(o.host, 'db.internal');
    assert.strictEqual(o.socketPath, undefined);
});
