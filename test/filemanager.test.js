const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'files-')));
process.env.FS_ALLOWED_ROOTS = root;
const { handleFileManager } = require('../filemanager');

const at = (...parts) => path.join(root, ...parts);
const ask = (action, payload) => new Promise((resolve) => handleFileManager({ task_id: 't', action, payload }, { emit: (_e, res) => resolve(res) }));

test('a link to a folder is listed as a folder', async () => {
    fs.mkdirSync(at('releases', '1'), { recursive: true });
    fs.symlinkSync(at('releases', '1'), at('current'));
    const { data } = await ask('FS_LIST', { path: root });
    const link = data.items.find((i) => i.name === 'current');
    assert.deepStrictEqual([link.isDir, link.isSymlink], [true, true]);
});

test('a copy has the same content, and does not replace anything', async () => {
    fs.mkdirSync(at('a'));
    fs.writeFileSync(at('a', 'x.txt'), 'one');
    assert.strictEqual((await ask('FS_COPY', { sourcePath: at('a'), destPath: at('b') })).error, null);
    assert.strictEqual(fs.readFileSync(at('b', 'x.txt'), 'utf8'), 'one');
    assert.match((await ask('FS_COPY', { sourcePath: at('a'), destPath: at('b') })).error, /already exists/);
    assert.match((await ask('FS_COPY', { sourcePath: at('a'), destPath: at('a', 'c') })).error, /into itself/);
});

test('moving a file does not replace one with the same name', async () => {
    fs.writeFileSync(at('y.txt'), 'new');
    fs.writeFileSync(at('b', 'y.txt'), 'old');
    assert.match((await ask('FS_RENAME', { oldPath: at('y.txt'), newPath: at('b', 'y.txt') })).error, /already exists/);
    assert.strictEqual(fs.readFileSync(at('b', 'y.txt'), 'utf8'), 'old');
    assert.strictEqual((await ask('FS_RENAME', { oldPath: at('y.txt'), newPath: at('z.txt') })).error, null);
});

test('a file that is not text is not opened', async () => {
    fs.writeFileSync(at('logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 255]));
    assert.match((await ask('FS_READ', { path: at('logo.png') })).error, /not a text file/);
    fs.writeFileSync(at('words.txt'), 'Grüße ✓');
    assert.strictEqual((await ask('FS_READ', { path: at('words.txt') })).data.content, 'Grüße ✓');
});
