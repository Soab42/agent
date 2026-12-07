'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const NGINX_CONF_DIR = process.env.NGINX_CONF_DIR || '/etc/nginx/sites-enabled';
// Same allowed-roots policy as filemanager.js — the only directories a site's
// files are ever deployed under.
const DELETABLE_ROOTS = (process.env.FS_ALLOWED_ROOTS || '/var/www,/home,/root/proplay')
    .split(',')
    .map((p) => path.resolve(p.trim()))
    .filter(Boolean);

const { startOrRestartPM2 } = require('./pm2-manager');

/** systemd unit for a php-fpm pool. Shape-checked: it reaches sudo systemctl. */
function phpFpmUnit(phpVersion) {
    if (phpVersion && /^\d+\.\d+$/.test(String(phpVersion))) return `php${phpVersion}-fpm`;
    return 'php-fpm';
}

function isValidId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value);
}

/**
 * A site name is usually its domain, so dots are allowed: without them the
 * process and vhost of every domain-named site survived its deletion.
 */
function isValidSiteName(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value) && !value.includes('..');
}

/**
 * Clean up all server-side resources for a site.
 */
async function handleSiteDelete(task, socket) {
    const { task_id, site_id, payload } = task;
    const { site_name, base_path } = payload;

    const results = {
        pm2: false,
        nginx: false,
        files: false,
        docker: false
    };

    try {
        // 0. Docker sites have a container instead of a PM2 process.
        if (payload.framework === 'DOCKER') {
            try {
                const { removeContainer } = require('./docker-manager');
                await removeContainer({ site_id, site_name, port: payload.port }, (m) => console.log(m));
                results.docker = true;
            } catch (e) {
                console.warn(`Docker: Could not remove container for ${site_name}: ${e.message}`);
            }
        }

        // 1. Delete PM2 process
        if (isValidId(site_id)) {
            try {
                await execFileAsync('pm2', ['delete', site_id]);
                await execFileAsync('pm2', ['save']);
                results.pm2 = true;
            } catch (e) {
                // Ignore if process doesn't exist under old name
                console.warn(`PM2: Could not delete process ${site_id}: ${e.message}`);
            }
        }

        if (payload.port && isValidSiteName(site_name)) {
            try {
                const pmName = `${site_name}-${payload.port}`;
                await execFileAsync('pm2', ['delete', pmName]);
                await execFileAsync('pm2', ['save']);
                results.pm2 = true;
            } catch (e) {
                // Ignore if process doesn't exist under new name
            }
        }

        // 2. Delete Nginx config
        try {
            if (!isValidSiteName(site_name)) {
                throw new Error(`Invalid site_name: ${site_name}`);
            }
            const configPath = path.join(NGINX_CONF_DIR, `${site_name}.conf`);
            if (fs.existsSync(configPath)) {
                await execFileAsync('sudo', ['rm', configPath]);
                await execFileAsync('sudo', ['nginx', '-t']);
                await execFileAsync('sudo', ['systemctl', 'reload', 'nginx']);
                results.nginx = true;
            }
            // The MCP token file goes last: a vhost still including it would
            // fail `nginx -t` for every site on the server.
            await require('./mcp').removeMcpAuth(site_name);
        } catch (e) {
            console.error(`Nginx: Failed to cleanup config for ${site_name}: ${e.message}`);
        }

        // 3. Delete site folder
        try {
            if (base_path && typeof base_path === 'string') {
                // Resolve first, then check containment — a naive
                // startsWith('/var/www') on an un-resolved path is bypassable
                // with "/var/www/../../etc" (rmSync follows the ".." same as
                // any other fs call).
                const resolved = path.resolve(base_path);
                const isDeletable = DELETABLE_ROOTS.some(
                    (root) => resolved !== root && resolved.startsWith(root + path.sep),
                );
                if (isDeletable && fs.existsSync(resolved)) {
                    fs.rmSync(resolved, { recursive: true, force: true });
                    results.files = true;
                } else {
                    console.warn(`Files: Skip deletion of potentially dangerous path: ${resolved}`);
                }
            }
        } catch (e) {
            console.error(`Files: Failed to delete path ${base_path}: ${e.message}`);
        }

        socket.emit('fs:response', { 
            task_id, 
            success: true, 
            details: results 
        });
        
        console.log(`✅ Site cleanup completed for ${site_name}`);

    } catch (err) {
        console.error(`❌ Site cleanup failed for ${site_name}: ${err.message}`);
        socket.emit('fs:response', { 
            task_id, 
            error: err.message 
        });
    }
}

/**
 * Restart a site's process using stored configuration.
 */
async function handleSiteRestart(task, socket) {
    const { task_id, site_id, payload } = task;
    const { site_name, framework, port, start_cmd, start_args, pm2_instances, base_path, root_folder } = payload;

    const pushLog = (msg, stream = 'stdout') => {
        console.log(`[${stream}] ${msg}`);
        socket.emit('site:log', { task_id, site_id, message: msg, stream });
    };

    try {
        const siteRoot = base_path;
        const currentLink = path.join(siteRoot, 'current');
        const projectDir = root_folder ? path.join(currentLink, root_folder) : currentLink;

        if (!fs.existsSync(projectDir)) {
            throw new Error(`Project directory not found: ${projectDir}. Have you deployed yet?`);
        }

        if (framework === 'DOCKER') {
            const { startOrRestartContainer } = require('./docker-manager');
            await startOrRestartContainer({
                site_id,
                site_name,
                port,
                docker_file: payload.docker_file,
                project_dir: projectDir
            }, pushLog);
        } else if (framework === 'LARAVEL') {
            // No per-site process: clear the caches php-fpm is holding and
            // reload the pool so the worker picks up the current release.
            pushLog('🧹 Clearing Laravel caches...');
            await execFileAsync('php', ['artisan', 'optimize:clear'], { cwd: projectDir })
                .catch((e) => pushLog(`⚠️  optimize:clear failed: ${e.message}`, 'stderr'));
            pushLog('🔄 Reloading PHP-FPM...');
            await execFileAsync('sudo', ['systemctl', 'reload', phpFpmUnit(payload.php_version)])
                .catch((e) => pushLog(`⚠️  PHP-FPM reload failed: ${e.message}`, 'stderr'));
        } else if (framework === 'STATIC') {
            // Nginx serves the files straight from current/ — there is no
            // process, and falling through to PM2 would start `npm start`
            // inside a folder of HTML.
            pushLog('⏩ Static site is served directly by Nginx — no process to restart.');
        } else if (framework === 'WORDPRESS') {
            // Pure php-fpm, no Node process: reloading the pool is the restart.
            pushLog('🔄 Reloading PHP-FPM...');
            await execFileAsync('sudo', ['systemctl', 'reload', phpFpmUnit(payload.php_version)])
                .catch((e) => pushLog(`⚠️  PHP-FPM reload failed: ${e.message}`, 'stderr'));
        } else {
            await startOrRestartPM2({
                site_id,
                site_name,
                framework,
                port,
                start_cmd,
                start_args,
                pm2_instances,
                project_dir: projectDir,
                mcp_runtime: payload.mcp_runtime,
                mcp_entry: payload.mcp_entry
            }, pushLog);
        }

        socket.emit('site:response', { task_id, success: true });
        console.log(`✅ Site restart completed for ${site_name}`);

    } catch (err) {
        console.error(`❌ Site restart failed for ${site_name}: ${err.message}`);
        socket.emit('site:response', { 
            task_id, 
            error: err.message 
        });
    }
}

module.exports = { handleSiteDelete, handleSiteRestart, isValidSiteName };
