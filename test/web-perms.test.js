const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectWebGroup, makeWebWritable } = require('../web-perms');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'webperms-')); }

function groupFile(lines) {
    const f = path.join(tmp(), 'group');
    fs.writeFileSync(f, lines.join('\n'));
    return f;
}

test('detects the first web group present', () => {
    assert.strictEqual(detectWebGroup(groupFile(['root:x:0:', 'nginx:x:101:'])), 'nginx');
    assert.strictEqual(detectWebGroup(groupFile(['www-data:x:33:proplay', 'nginx:x:101:'])), 'www-data');
    assert.strictEqual(detectWebGroup(groupFile(['root:x:0:'])), null);
});

test('hands existing dirs to the web group and skips missing ones', async () => {
    const base = tmp();
    fs.mkdirSync(path.join(base, 'storage'));
    const calls = [];
    const group = await makeWebWritable(base, ['storage', 'bootstrap/cache'], () => {}, {
        groupFile: groupFile(['www-data:x:33:']), user: 'proplay',
        run: async (cmd, args) => { calls.push([cmd, ...args]); },
    });
    assert.strictEqual(group, 'www-data');
    assert.deepStrictEqual(calls[0], ['find', fs.realpathSync(path.join(base, 'storage')), '-user', 'proplay', '!', '-type', 'l', '-exec', 'chgrp', 'www-data', '{}', '+']);
    assert.ok(calls.every((c) => !c.join(' ').includes('bootstrap')));
    assert.ok(calls.every((c) => c.includes('-user')), 'only files the agent owns');
    assert.ok(calls.some((c) => c.includes('2775')) && calls.some((c) => c.includes('664')));
});

test('does nothing when none of the dirs exist', async () => {
    const group = await makeWebWritable(tmp(), ['storage'], () => {}, {
        groupFile: groupFile([]),
        run: async () => { throw new Error('should not run'); },
    });
    assert.strictEqual(group, null);
});

test('a chgrp failure throws with the usermod fix', async () => {
    const base = tmp();
    fs.mkdirSync(path.join(base, 'storage'));
    const logs = [];
    await assert.rejects(
        makeWebWritable(base, ['storage'], (m) => logs.push(m), {
            groupFile: groupFile(['www-data:x:33:']),
            run: async () => { const e = new Error('x'); e.stderr = 'chgrp: changing group: Operation not permitted'; throw e; },
        }),
        /usermod -aG www-data/,
    );
    assert.match(logs[0], /Operation not permitted/);
});

test('follows a symlinked dir to its target', async () => {
    const base = tmp();
    const shared = path.join(tmp(), 'storage');
    fs.mkdirSync(shared);
    fs.symlinkSync(shared, path.join(base, 'storage'));
    const calls = [];
    await makeWebWritable(base, ['storage'], () => {}, {
        groupFile: groupFile(['www-data:x:33:']), user: 'proplay',
        run: async (cmd, args) => { calls.push([cmd, ...args]); },
    });
    assert.strictEqual(calls[0][1], fs.realpathSync(shared));
});
