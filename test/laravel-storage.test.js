const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { linkSharedStorage, STORAGE_SKELETON } = require('../laravel-storage');

const symlink = (target, link) => fs.symlinkSync(target, link);

/** A site root with shared/ and a Laravel release whose storage holds `files`. */
function site() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lvstore-'));
    const sharedDir = path.join(root, 'shared');
    fs.mkdirSync(sharedDir);
    const release = (id, files = {}) => {
        const dir = path.join(root, 'releases', id);
        fs.mkdirSync(path.join(dir, 'storage', 'app'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'artisan'), '');
        for (const [f, c] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(dir, 'storage', f)), { recursive: true });
            fs.writeFileSync(path.join(dir, 'storage', f), c);
        }
        return dir;
    };
    return { root, sharedDir, release };
}

test('first deploy seeds shared storage from the live release and links it', () => {
    const { sharedDir, release } = site();
    const live = release('r1', { 'app/public/avatar.png': 'img', 'logs/laravel.log': 'old log' });
    const next = release('r2', { 'app/.gitignore': '*' });

    const shared = linkSharedStorage({ sharedDir, projectDir: next, liveProjectDir: live, symlink });

    assert.strictEqual(fs.readlinkSync(path.join(next, 'storage')), shared);
    assert.strictEqual(fs.readFileSync(path.join(next, 'storage/app/public/avatar.png'), 'utf8'), 'img');
    for (const d of STORAGE_SKELETON) assert.ok(fs.existsSync(path.join(shared, d)), d);
    // A copy: the live release keeps its own files for rollback.
    assert.ok(fs.lstatSync(path.join(live, 'storage')).isDirectory());
    assert.ok(fs.existsSync(path.join(live, 'storage/app/public/avatar.png')));
});

test('later deploys reuse shared storage and drop the release copy', () => {
    const { sharedDir, release } = site();
    const first = release('r1');
    const shared = linkSharedStorage({ sharedDir, projectDir: first, liveProjectDir: null, symlink });
    fs.writeFileSync(path.join(shared, 'app/public/upload.txt'), 'kept');

    const second = release('r2', { 'app/public/upload.txt': 'from repo' });
    linkSharedStorage({ sharedDir, projectDir: second, liveProjectDir: first, symlink });

    assert.strictEqual(fs.readFileSync(path.join(second, 'storage/app/public/upload.txt'), 'utf8'), 'kept');
});

test('an already linked release is left alone', () => {
    const { sharedDir, release } = site();
    const dir = release('r1');
    linkSharedStorage({ sharedDir, projectDir: dir, symlink });
    let called = false;
    linkSharedStorage({ sharedDir, projectDir: dir, symlink: () => { called = true; } });
    assert.strictEqual(called, false);
});

test('a project without artisan is not touched', () => {
    const { sharedDir, release } = site();
    const dir = release('r1');
    fs.rmSync(path.join(dir, 'artisan'));
    assert.strictEqual(linkSharedStorage({ sharedDir, projectDir: dir, symlink }), null);
    assert.ok(fs.lstatSync(path.join(dir, 'storage')).isDirectory());
    assert.strictEqual(fs.existsSync(path.join(sharedDir, 'storage')), false);
});
