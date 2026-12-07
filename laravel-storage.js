'use strict';

const fs = require('fs');
const path = require('path');

// What Laravel expects under storage/ (the laravel/laravel skeleton). Missing
// ones are created, since view:cache and file sessions fail without them.
const STORAGE_SKELETON = [
    'app/public',
    'framework/cache/data',
    'framework/sessions',
    'framework/testing',
    'framework/views',
    'logs',
];

function isRealDir(p) {
    try { return fs.lstatSync(p).isDirectory(); } catch { return false; }
}

/**
 * Points a Laravel release's storage/ at <shared>/storage, so uploads, logs
 * and sessions outlive the release they were written in.
 *
 * The first time, shared/storage is seeded from the live release's storage
 * (so uploads made before storage was shared carry over), or else from the new
 * release's own storage (the repo's skeleton). It is a copy, not a move: older
 * releases keep their own storage, so rolling back to one still works.
 *
 * Returns the shared storage path, or null when projectDir isn't a Laravel app.
 */
function linkSharedStorage({ sharedDir, projectDir, liveProjectDir, pushLog = () => {}, symlink }) {
    if (!fs.existsSync(path.join(projectDir, 'artisan'))) {
        pushLog('ℹ️  No artisan file in the project directory: storage/ is not shared.');
        return null;
    }
    const sharedStorage = path.join(sharedDir, 'storage');
    const releaseStorage = path.join(projectDir, 'storage');

    if (!fs.existsSync(sharedStorage)) {
        const liveStorage = liveProjectDir ? path.join(liveProjectDir, 'storage') : null;
        const source = liveStorage && isRealDir(liveStorage) ? liveStorage
            : isRealDir(releaseStorage) ? releaseStorage
                : null;
        if (source) {
            pushLog(`📦 Creating shared storage from ${source === liveStorage ? 'the live release' : 'this release'}...`);
            try {
                fs.cpSync(source, sharedStorage, { recursive: true, verbatimSymlinks: true });
            } catch (err) {
                // Keep deploying: the live release still has its files, and a
                // half-seeded storage beats failing every deploy from now on.
                pushLog(`⚠️  Some files were not copied into shared storage (${err.message}). They are still in ${source}.`, 'stderr');
            }
        }
    }
    for (const dir of STORAGE_SKELETON) {
        fs.mkdirSync(path.join(sharedStorage, dir), { recursive: true });
    }

    let linked = false;
    try { linked = fs.readlinkSync(releaseStorage) === sharedStorage; } catch {}
    if (!linked) {
        fs.rmSync(releaseStorage, { recursive: true, force: true });
        symlink(sharedStorage, releaseStorage, pushLog);
    }
    pushLog(`🗃️  storage/ is shared across releases (${sharedStorage}).`);
    return sharedStorage;
}

module.exports = { linkSharedStorage, STORAGE_SKELETON };
