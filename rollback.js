'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const SITES_ROOT = process.env.SITES_ROOT || '/var/www';

function isValidId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value);
}

async function rollback(task, socket) {
    const { site_id, payload } = task;
    const { site_name, release_id, port } = payload;

    if (!isValidId(site_name) || !isValidId(release_id)) {
        console.error(`Rollback failed: invalid site_name/release_id`);
        socket.emit('deploy:status', { siteId: site_id, status: 'FAILED' });
        return;
    }

    const siteRoot = path.join(SITES_ROOT, site_name);
    const releaseDir = path.join(siteRoot, 'releases', release_id);
    const currentLink = path.join(siteRoot, 'current');

    try {
        if (!fs.existsSync(releaseDir)) {
            throw new Error(`Release directory not found: ${release_id}`);
        }

        // Atomic swap: create the new symlink at a temp name, then rename()
        // over "current" — rename is atomic, so there is never a moment
        // where "current" doesn't exist (unlink-then-symlink had a window
        // where a crash mid-swap left the site with no "current" at all).
        const tempLink = `${currentLink}.tmp-${process.pid}`;
        if (fs.existsSync(tempLink)) fs.rmSync(tempLink, { force: true });
        fs.symlinkSync(releaseDir, tempLink);
        fs.renameSync(tempLink, currentLink);

        // Sites are run under PM2 (see pm2-manager.js), not a systemd unit
        // named after the site — restarting via systemctl here was a no-op
        // (or an error) that never actually restarted the running process.
        const pmName = port ? `${site_name}-${port}` : site_name;
        await execFileAsync('pm2', ['restart', pmName]);

        console.log(`✅ Rolled back to ${release_id}`);
        socket.emit('deploy:status', { siteId: site_id, status: 'SUCCESS' });
    } catch (err) {
        console.error(`Rollback failed: ${err.message}`);
        socket.emit('deploy:status', { siteId: site_id, status: 'FAILED' });
    }
}

module.exports = { rollback };
