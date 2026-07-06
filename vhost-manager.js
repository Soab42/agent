'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');
const { promisify } = require('util');
const { renderVhostTemplate } = require('./vhost-templates');

const execAsync = promisify(exec);
const NGINX_ROOT = process.env.NGINX_ROOT || '/etc/nginx';

/**
 * Validate a config file name and resolve it under the given directory.
 * Rejects path traversal and shell metacharacters by charset restriction.
 */
function sanitizeFileName(name, dir) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || name.includes('..')) {
        throw new Error(`Invalid config file name: ${name}`);
    }
    const resolved = path.resolve(dir, name);
    if (!resolved.startsWith(dir + path.sep)) {
        throw new Error(`Invalid config file name: ${name}`);
    }
    return resolved;
}

/**
 * Detect the nginx config layout on this server.
 * debian: sites-available is the source of truth, sites-enabled holds symlinks.
 * confd:  everything lives in conf.d and is always enabled.
 */
function detectLayout() {
    const availableDir = path.join(NGINX_ROOT, 'sites-available');
    const enabledDir = path.join(NGINX_ROOT, 'sites-enabled');
    if (fs.existsSync(availableDir)) {
        return { layout: 'debian', supportsToggle: true, sourceDir: availableDir, enabledDir };
    }
    return { layout: 'confd', supportsToggle: false, sourceDir: path.join(NGINX_ROOT, 'conf.d'), enabledDir: null };
}

function parseVhost(filePath, fileName, enabled) {
    let content = '';
    let stat = null;
    try {
        content = fs.readFileSync(filePath, 'utf8');
        stat = fs.statSync(filePath);
    } catch (e) {
        return null;
    }

    const serverNames = [...content.matchAll(/server_name\s+([^;]+);/g)]
        .flatMap(m => m[1].trim().split(/\s+/))
        .filter((v, i, a) => a.indexOf(v) === i);
    const listens = [...content.matchAll(/listen\s+([^;]+);/g)]
        .map(m => m[1].trim())
        .filter((v, i, a) => a.indexOf(v) === i);
    const ssl = listens.some(l => l.includes('ssl')) || /(^|\n)\s*ssl_certificate\s/.test(content);

    return {
        name: fileName.endsWith('.conf') ? fileName.slice(0, -5) : fileName,
        fileName,
        path: filePath,
        enabled,
        serverNames,
        listens,
        ssl,
        size: stat.size,
        mtime: stat.mtime,
    };
}

async function nginxTest() {
    try {
        const { stdout, stderr } = await execAsync('sudo nginx -t', { timeout: 15000 });
        return { ok: true, output: `${stderr || ''}${stdout || ''}`.trim() };
    } catch (err) {
        return { ok: false, output: `${err.stderr || ''}${err.stdout || ''}`.trim() || err.message };
    }
}

async function testAndReload() {
    const test = await nginxTest();
    if (!test.ok) {
        const err = new Error(`nginx config test failed:\n${test.output}`);
        err.testOutput = test.output;
        throw err;
    }
    await execAsync('sudo systemctl reload nginx', { timeout: 15000 });
}

/** Write content to a root-owned destination via a temp file + sudo mv. */
async function sudoWrite(destPath, content) {
    const tmpPath = path.join(os.tmpdir(), `vhost-${Date.now()}-${path.basename(destPath)}`);
    fs.writeFileSync(tmpPath, content);
    await execAsync(`sudo mv '${tmpPath}' '${destPath}'`);
}

function readIfExists(filePath) {
    try {
        return fs.readFileSync(filePath, 'utf8');
    } catch (e) {
        return null;
    }
}

function isEnabled(layoutInfo, fileName) {
    if (layoutInfo.layout !== 'debian') return true;
    return fs.existsSync(path.join(layoutInfo.enabledDir, fileName));
}

async function listVhosts() {
    const layoutInfo = detectLayout();
    const vhosts = [];
    let entries = [];
    try {
        entries = fs.readdirSync(layoutInfo.sourceDir);
    } catch (e) {
        throw new Error(`Cannot read ${layoutInfo.sourceDir}: ${e.message}`);
    }

    for (const fileName of entries) {
        const filePath = path.join(layoutInfo.sourceDir, fileName);
        let stat;
        try {
            stat = fs.statSync(filePath); // follows symlinks
        } catch (e) {
            continue;
        }
        if (!stat.isFile()) continue;
        const vhost = parseVhost(filePath, fileName, isEnabled(layoutInfo, fileName));
        if (vhost) vhosts.push(vhost);
    }

    // Debian: also surface configs that only exist in sites-enabled (no sites-available copy)
    if (layoutInfo.layout === 'debian' && fs.existsSync(layoutInfo.enabledDir)) {
        for (const fileName of fs.readdirSync(layoutInfo.enabledDir)) {
            if (vhosts.some(v => v.fileName === fileName)) continue;
            const filePath = path.join(layoutInfo.enabledDir, fileName);
            let stat;
            try {
                stat = fs.statSync(filePath);
            } catch (e) {
                continue;
            }
            if (!stat.isFile()) continue;
            const vhost = parseVhost(filePath, fileName, true);
            if (vhost) vhosts.push(vhost);
        }
    }

    vhosts.sort((a, b) => a.fileName.localeCompare(b.fileName));
    return { layout: layoutInfo.layout, supportsToggle: layoutInfo.supportsToggle, vhosts };
}

async function getVhost({ file_name }) {
    const layoutInfo = detectLayout();
    let filePath = sanitizeFileName(file_name, layoutInfo.sourceDir);
    if (!fs.existsSync(filePath) && layoutInfo.layout === 'debian') {
        // Config may exist only in sites-enabled
        filePath = sanitizeFileName(file_name, layoutInfo.enabledDir);
    }
    if (!fs.existsSync(filePath)) {
        throw new Error(`Config not found: ${file_name}`);
    }
    return {
        content: fs.readFileSync(filePath, 'utf8'),
        path: filePath,
        enabled: isEnabled(layoutInfo, file_name),
    };
}

async function saveVhost({ file_name, content }) {
    const layoutInfo = detectLayout();
    let filePath = sanitizeFileName(file_name, layoutInfo.sourceDir);
    if (!fs.existsSync(filePath) && layoutInfo.layout === 'debian') {
        filePath = sanitizeFileName(file_name, layoutInfo.enabledDir);
    }
    if (!fs.existsSync(filePath)) {
        throw new Error(`Config not found: ${file_name}`);
    }

    const backup = readIfExists(filePath);
    await sudoWrite(filePath, content);

    try {
        await testAndReload();
    } catch (err) {
        if (backup !== null) await sudoWrite(filePath, backup);
        throw err;
    }
    return { success: true };
}

async function createVhost({ file_name, template, domains, port, doc_root, php_version }) {
    const layoutInfo = detectLayout();
    const filePath = sanitizeFileName(file_name, layoutInfo.sourceDir);
    const enabledPath = layoutInfo.layout === 'debian'
        ? sanitizeFileName(file_name, layoutInfo.enabledDir)
        : null;

    if (fs.existsSync(filePath) || (enabledPath && fs.existsSync(enabledPath))) {
        throw new Error(`A config named ${file_name} already exists`);
    }

    const name = file_name.endsWith('.conf') ? file_name.slice(0, -5) : file_name;
    const config = renderVhostTemplate(template, {
        name,
        domains,
        port,
        docRoot: doc_root,
        phpVersion: php_version,
    });

    await sudoWrite(filePath, config);
    if (enabledPath) {
        await execAsync(`sudo ln -sf '${filePath}' '${enabledPath}'`);
    }

    try {
        await testAndReload();
    } catch (err) {
        if (enabledPath) await execAsync(`sudo rm -f '${enabledPath}'`);
        await execAsync(`sudo rm -f '${filePath}'`);
        throw err;
    }
    return { success: true, path: filePath };
}

async function deleteVhost({ file_name }) {
    const layoutInfo = detectLayout();
    const filePath = sanitizeFileName(file_name, layoutInfo.sourceDir);
    const enabledPath = layoutInfo.layout === 'debian'
        ? sanitizeFileName(file_name, layoutInfo.enabledDir)
        : null;

    if (!fs.existsSync(filePath) && !(enabledPath && fs.existsSync(enabledPath))) {
        throw new Error(`Config not found: ${file_name}`);
    }

    // Only config files are removed — doc roots and logs are never touched.
    const backup = readIfExists(filePath);
    if (enabledPath) await execAsync(`sudo rm -f '${enabledPath}'`);
    await execAsync(`sudo rm -f '${filePath}'`);

    try {
        await testAndReload();
    } catch (err) {
        // e.g. another config includes this file — restore it
        if (backup !== null) await sudoWrite(filePath, backup);
        throw err;
    }
    return { success: true };
}

async function enableVhost({ file_name }) {
    const layoutInfo = detectLayout();
    if (layoutInfo.layout !== 'debian') {
        throw new Error('not_supported');
    }
    const filePath = sanitizeFileName(file_name, layoutInfo.sourceDir);
    const enabledPath = sanitizeFileName(file_name, layoutInfo.enabledDir);
    if (!fs.existsSync(filePath)) {
        throw new Error(`Config not found: ${file_name}`);
    }

    await execAsync(`sudo ln -sf '${filePath}' '${enabledPath}'`);
    try {
        await testAndReload();
    } catch (err) {
        await execAsync(`sudo rm -f '${enabledPath}'`);
        throw err;
    }
    return { success: true };
}

async function disableVhost({ file_name }) {
    const layoutInfo = detectLayout();
    if (layoutInfo.layout !== 'debian') {
        throw new Error('not_supported');
    }
    const enabledPath = sanitizeFileName(file_name, layoutInfo.enabledDir);
    if (!fs.existsSync(enabledPath)) {
        throw new Error(`Config is not enabled: ${file_name}`);
    }

    // Remove only the symlink — the sites-available file is preserved.
    await execAsync(`sudo rm -f '${enabledPath}'`);
    await testAndReload();
    return { success: true };
}

async function nginxStatus() {
    const { stdout } = await execAsync(
        'systemctl show nginx --no-pager --property=ActiveState,SubState,MainPID,ExecMainStartTimestamp',
        { timeout: 5000 },
    );
    const fields = {};
    for (const line of stdout.split('\n')) {
        const idx = line.indexOf('=');
        if (idx > -1) fields[line.substring(0, idx).trim()] = line.substring(idx + 1).trim();
    }

    let version = null;
    try {
        // nginx -v writes to stderr
        const { stderr } = await execAsync('nginx -v', { timeout: 5000 });
        version = (stderr || '').replace('nginx version:', '').trim() || null;
    } catch (e) {}

    return {
        active: fields.ActiveState === 'active',
        activeState: fields.ActiveState || 'unknown',
        subState: fields.SubState || 'unknown',
        pid: fields.MainPID && fields.MainPID !== '0' ? parseInt(fields.MainPID) : null,
        startedAt: fields.ExecMainStartTimestamp || null,
        version,
    };
}

async function nginxReload() {
    await testAndReload();
    return { success: true };
}

const DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;
const EMAIL_RE = /^[^\s@"';$`|&<>]+@[^\s@"';$`|&<>]+\.[^\s@"';$`|&<>]+$/;

/** Ensure certbot + the nginx plugin are installed (Debian/Ubuntu). */
async function ensureCertbot() {
    try {
        await execAsync('certbot --version', { timeout: 10000 });
    } catch (e) {
        await execAsync(
            'sudo apt-get update && sudo apt-get install -y certbot python3-certbot-nginx',
            { timeout: 180000 },
        );
    }
}

/**
 * Obtain and install a Let's Encrypt certificate for a vhost using the certbot
 * nginx plugin. certbot rewrites the matching server block in place (adds the
 * 443 listener + cert paths + HTTP→HTTPS redirect) and reloads nginx, so the
 * live vhost list reflects SSL on the next read — no manual config edit needed.
 */
async function issueSsl({ domains, email }) {
    if (!Array.isArray(domains) || domains.length === 0) {
        throw new Error('At least one domain is required for SSL');
    }
    if (!email || !EMAIL_RE.test(email)) {
        throw new Error("A valid email is required for Let's Encrypt registration");
    }
    const clean = domains.map((d) => String(d).trim()).filter(Boolean);
    for (const d of clean) {
        if (!DOMAIN_RE.test(d)) {
            throw new Error(`Cannot issue SSL for "${d}" — it must be a public domain name (not "_", localhost or an IP).`);
        }
    }

    await ensureCertbot();

    const domainArgs = clean.map((d) => `-d ${d}`).join(' ');
    const cmd = `sudo certbot --nginx ${domainArgs} --non-interactive --agree-tos -m ${email} --redirect`;
    try {
        const { stdout, stderr } = await execAsync(cmd, { timeout: 110000 });
        return { success: true, output: `${stderr || ''}${stdout || ''}`.trim() };
    } catch (err) {
        const out = `${err.stderr || ''}${err.stdout || ''}`.trim();
        throw new Error(out || err.message);
    }
}

async function handleVhost(task, socket) {
    const { task_id, action, payload = {} } = task;

    const respond = (data, error = null) => {
        socket.emit('nginx:response', { task_id, action, data, error });
    };

    try {
        switch (action) {
            case 'NGINX_VHOST_LIST':
                respond(await listVhosts());
                break;
            case 'NGINX_VHOST_GET':
                respond(await getVhost(payload));
                break;
            case 'NGINX_VHOST_SAVE':
                respond(await saveVhost(payload));
                break;
            case 'NGINX_VHOST_CREATE':
                respond(await createVhost(payload));
                break;
            case 'NGINX_VHOST_DELETE':
                respond(await deleteVhost(payload));
                break;
            case 'NGINX_VHOST_ENABLE':
                respond(await enableVhost(payload));
                break;
            case 'NGINX_VHOST_DISABLE':
                respond(await disableVhost(payload));
                break;
            case 'NGINX_TEST':
                respond(await nginxTest());
                break;
            case 'NGINX_RELOAD':
                respond(await nginxReload());
                break;
            case 'NGINX_STATUS':
                respond(await nginxStatus());
                break;
            case 'NGINX_VHOST_SSL':
                respond(await issueSsl(payload));
                break;
            default:
                respond(null, `Unknown nginx vhost action: ${action}`);
        }
    } catch (err) {
        console.error(`❌ Nginx vhost action ${action} failed: ${err.message}`);
        respond(null, err.message);
    }
}

module.exports = { handleVhost, sanitizeFileName };
