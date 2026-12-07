'use strict';

const fs = require('fs');
const path = require('path');

const SITES_ROOT = process.env.SITES_ROOT || '/var/www';

function isValidId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value);
}

async function rollback(task, socket) {
    const { site_id, payload } = task;
    const { site_name, release_id, port, base_path } = payload;

    if (!isValidId(site_name) || !isValidId(release_id)) {
        console.error(`Rollback failed: invalid site_name/release_id`);
        socket.emit('deploy:status', { siteId: site_id, status: 'FAILED' });
        return;
    }

    // base_path is what deploys actually use (/home/<user>/proplay/<domain>);
    // falling back to SITES_ROOT/<site_name> only covers the legacy layout.
    const siteRoot = base_path || path.join(SITES_ROOT, site_name);
    const releaseDir = path.join(siteRoot, 'releases', release_id);
    const currentLink = path.join(siteRoot, 'current');

    try {
        if (!fs.existsSync(releaseDir)) {
            // The control plane decides between rollback and restore from the
            // deployment's recorded state, so reaching here means that record
            // disagreed with the disk. Say which it is: a plain "failed"
            // leaves no way to tell a missing release from a broken restart.
            socket.emit('deploy:status', {
                siteId: site_id,
                status: 'FAILED',
                needsRestore: true,
                releaseId: release_id,
                failedStep: `Release ${release_id} has no files on this server — it must be restored, not rolled back.`,
            });
            console.error(`Rollback failed: release ${release_id} is not on disk`);
            return;
        }

        // Atomic swap: create the new symlink at a temp name, then rename()
        // over "current" — rename is atomic, so there is never a moment
        // where "current" doesn't exist (unlink-then-symlink had a window
        // where a crash mid-swap left the site with no "current" at all).
        const tempLink = `${currentLink}.tmp-${process.pid}`;
        if (fs.existsSync(tempLink)) fs.rmSync(tempLink, { force: true });
        fs.symlinkSync(releaseDir, tempLink);
        fs.renameSync(tempLink, currentLink);

        const framework = payload.framework;
        const projectDir = payload.root_folder ? path.join(currentLink, payload.root_folder) : currentLink;
        const log = (m) => console.log(m);
        if (framework === 'DOCKER') {
            // The running container was built from the release being left;
            // `pm2 restart` would do nothing for it. Rebuild from the release
            // `current` now points to (the build cache makes this quick).
            const { startOrRestartContainer } = require('./docker-manager');
            await startOrRestartContainer({
                site_id, site_name, port, docker_file: payload.docker_file, project_dir: projectDir,
            }, log);
        } else if (['STATIC', 'REACT_SPA', 'LARAVEL', 'WORDPRESS'].includes(framework)) {
            // Served straight from current/ by nginx or php-fpm; the symlink
            // swap above is the whole rollback.
        } else {
            // PM2 records the *resolved* working directory (releases/<id>, not
            // the `current` symlink), so `pm2 restart` after the swap starts
            // the release being left all over again. Re-create the process
            // from `current`, exactly as a deploy or Restart does.
            if ('start_cmd' in payload) {
                const { startOrRestartPM2 } = require('./pm2-manager');
                await startOrRestartPM2({
                    site_id,
                    site_name,
                    framework,
                    port,
                    start_cmd: payload.start_cmd,
                    start_args: payload.start_args,
                    pm2_instances: payload.pm2_instances,
                    project_dir: projectDir,
                    mcp_runtime: payload.mcp_runtime,
                    mcp_entry: payload.mcp_entry,
                }, log);
            } else {
                // A control plane older than this agent doesn't send the start
                // settings. Guessing them could run the wrong command, and
                // restarting would report a rollback that didn't happen.
                throw new Error('The control plane did not send the start settings needed to roll back — update the Proplay backend, or use Restart on the site.');
            }
        }

        console.log(`✅ Rolled back to ${release_id}`);
        socket.emit('deploy:status', { siteId: site_id, status: 'SUCCESS', releaseId: release_id });
    } catch (err) {
        console.error(`Rollback failed: ${err.message}`);
        socket.emit('deploy:status', { siteId: site_id, status: 'FAILED' });
    }
}

module.exports = { rollback };
