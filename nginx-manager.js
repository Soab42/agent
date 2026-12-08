'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { generateNginxConfig } = require('./nginx');
const { sanitizeFileName } = require('./vhost-manager');

const execFileAsync = promisify(execFile);
const NGINX_CONF_DIR = process.env.NGINX_CONF_DIR || '/etc/nginx/sites-enabled';

function run(cmd, args, opts = {}) {
    return execFileAsync(cmd, args, opts);
}

/** Write content to a root-owned nginx path via a randomized temp file + sudo mv. */
async function sudoWriteConfig(destPath, content) {
    const tempPath = path.join(os.tmpdir(), `nginx-${crypto.randomBytes(8).toString('hex')}.conf`);
    fs.writeFileSync(tempPath, content, { mode: 0o644 });
    try {
        await run('sudo', ['mv', tempPath, destPath]);
    } finally {
        try { fs.rmSync(tempPath, { force: true }); } catch (e) {}
    }
}

/**
 * The file behind a link into sites-available. Writing over the link instead
 * would leave two configs of the same name, and the old one is the one other
 * pages show.
 */
function linkTarget(configPath) {
    try {
        const target = fs.realpathSync(configPath);
        const available = path.join(fs.realpathSync(path.dirname(configPath)), '..', 'sites-available');
        if (path.dirname(target) === available) return target;
    } catch (e) { /* No file yet. */ }
    return configPath;
}

async function testAndReload() {
    await run('sudo', ['nginx', '-t']);
    await run('sudo', ['systemctl', 'reload', 'nginx']);
}

async function handleNginxGet(task, socket) {
    const { site_name } = task.payload;
    let configPath;
    try {
        configPath = sanitizeFileName(`${site_name}.conf`, NGINX_CONF_DIR);
    } catch (err) {
        return socket.emit('nginx:response', { task_id: task.task_id, error: err.message });
    }

    try {
        if (!fs.existsSync(configPath)) {
            return socket.emit('nginx:response', { task_id: task.task_id, error: `Nginx config not found for ${site_name} at expected path: ${configPath}` });
        }
        const content = fs.readFileSync(configPath, 'utf8');
        socket.emit('nginx:response', { task_id: task.task_id, content });
    } catch (err) {
        socket.emit('nginx:response', { task_id: task.task_id, error: err.message });
    }
}

async function handleNginxSave(task, socket) {
    const { site_name, content } = task.payload;

    try {
        // sanitizeFileName rejects any site_name with path/shell metacharacters,
        // so configPath (and the derived destination) is always a safe,
        // in-directory path before the privileged mv runs.
        const configPath = linkTarget(sanitizeFileName(`${site_name}.conf`, NGINX_CONF_DIR));
        const previous = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
        await sudoWriteConfig(configPath, content);
        try {
            await testAndReload();
        } catch (err) {
            // A config that fails `nginx -t` must not stay on disk: the next
            // reload, for any site, would fail on it.
            if (previous !== null) await sudoWriteConfig(configPath, previous);
            else await run('sudo', ['rm', '-f', configPath]);
            throw err;
        }
        socket.emit('nginx:response', { task_id: task.task_id, success: true });
    } catch (err) {
        socket.emit('nginx:response', { task_id: task.task_id, error: err.message });
    }
}

async function handleNginxUpdate(task, socket) {
    const { task_id, site_id, payload } = task;
    console.log(`🌐 Received NGINX_UPDATE for site: ${payload.site_name}, SSL enabled: ${payload.ssl_enabled}`);
    const { site_name, domain, framework, port, base_path, root_folder, redirects } = payload;

    try {
        // Validate + resolve target paths first; sanitizeFileName throws on any
        // unsafe site_name before we build/move anything.
        const enabledFile = sanitizeFileName(`${site_name}.conf`, NGINX_CONF_DIR);
        const availableDir = NGINX_CONF_DIR.replace('sites-enabled', 'sites-available');
        const hasAvailableDir = fs.existsSync(availableDir);
        const availableFile = hasAvailableDir
            ? sanitizeFileName(`${site_name}.conf`, availableDir)
            : null;

        // MCP sites: write the auth snippet the vhost includes (or a locked
        // one if this task carried no auth settings) before nginx -t sees it.
        let mcpAuthPath;
        if (framework === 'MCP_SERVER') {
            const { prepareMcpAuth } = require('./mcp');
            mcpAuthPath = (await prepareMcpAuth(site_name, payload.mcp_auth || null)).path;
        }

        const config = generateNginxConfig({
            site_name,
            framework,
            port,
            domain,
            base_path,
            root_folder,
            ssl_enabled: payload.ssl_enabled,
            redirects,
            php_version: payload.php_version,
            mcp_auth_path: mcpAuthPath
        });
        console.log(`📄 Generated Nginx config (first 100 chars): ${config.substring(0, 100)}...`);

        // What Nginx reads now, through the link if there is one.
        const previous = fs.existsSync(enabledFile) ? fs.readFileSync(enabledFile, 'utf8') : null;

        // Debian-style robust update: available -> enabled link
        if (availableFile) {
            await sudoWriteConfig(availableFile, config);
            // Ensure a symlink (not a stale regular file) sits in sites-enabled
            try {
                const stat = fs.lstatSync(enabledFile);
                if (!stat.isSymbolicLink()) {
                    await run('sudo', ['rm', '-f', enabledFile]);
                }
            } catch (e) {}
            await run('sudo', ['ln', '-sf', availableFile, enabledFile]);
        } else {
            await sudoWriteConfig(enabledFile, config);
        }

        try {
            await testAndReload();
        } catch (err) {
            // As in handleNginxSave: a config that fails `nginx -t` would also
            // block the next reload of every other site on the server.
            if (previous !== null) {
                await sudoWriteConfig(availableFile || enabledFile, previous);
            } else {
                await run('sudo', ['rm', '-f', enabledFile]);
                if (availableFile) await run('sudo', ['rm', '-f', availableFile]);
            }
            throw err;
        }

        console.log(`✅ Nginx config updated for ${site_name}`);
        socket.emit('nginx:response', { task_id: task_id, success: true });
    } catch (err) {
        console.error(`❌ Failed to update Nginx for ${site_name}: ${err.message}`);
        socket.emit('nginx:response', {
            task_id: task_id,
            error: err.message
        });
    }
}

module.exports = { handleNginxUpdate, handleNginxGet, handleNginxSave };
