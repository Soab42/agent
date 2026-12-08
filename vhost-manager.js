'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { renderVhostTemplate } = require('./vhost-templates');

const execFileAsync = promisify(execFile);
const NGINX_ROOT = process.env.NGINX_ROOT || '/etc/nginx';

/**
 * Run a command with an argv array and no shell. Every privileged operation
 * in this module goes through here (or execFileAsync directly) — never a
 * shell string — so file names, domains, and emails can't be interpreted as
 * shell syntax regardless of validation correctness upstream.
 */
function run(cmd, args, opts = {}) {
    return execFileAsync(cmd, args, opts);
}

/**
 * Validate a config file name and resolve it under the given directory.
 * Rejects path traversal and shell metacharacters by charset restriction.
 */
/**
 * MCP bearer-auth snippets (see mcp.js) sit beside the vhosts but hold a
 * token: never list them, and refuse every vhost action on them.
 */
const MCP_AUTH_SUFFIX = '.mcp-auth';
function isReservedFile(name) {
    return typeof name === 'string' && name.endsWith(MCP_AUTH_SUFFIX);
}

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
        const { stdout, stderr } = await run('sudo', ['nginx', '-t'], { timeout: 15000 });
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
    await run('sudo', ['systemctl', 'reload', 'nginx'], { timeout: 15000 });
}

/** Write content to a root-owned destination via a temp file + sudo mv. */
async function sudoWrite(destPath, content) {
    // Randomized temp name (not derived from a predictable site name) to avoid
    // a symlink race on a shared /tmp before the privileged mv.
    const tmpPath = path.join(os.tmpdir(), `vhost-${crypto.randomBytes(8).toString('hex')}.conf`);
    fs.writeFileSync(tmpPath, content, { mode: 0o644 });
    try {
        await run('sudo', ['mv', tmpPath, destPath]);
    } finally {
        try { fs.rmSync(tmpPath, { force: true }); } catch (e) {}
    }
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

/** The entry in sites-enabled when it is a file of its own, not a link. */
function enabledFile(layoutInfo, fileName) {
    if (layoutInfo.layout !== 'debian') return null;
    const enabledPath = sanitizeFileName(fileName, layoutInfo.enabledDir);
    try {
        return fs.lstatSync(enabledPath).isFile() ? enabledPath : null;
    } catch (e) {
        return null;
    }
}

/**
 * The file nginx reads for this config. That is the one in sites-enabled when
 * it is not a link: a copy of the same name in sites-available is then stale.
 */
function configFile(layoutInfo, fileName) {
    const own = enabledFile(layoutInfo, fileName);
    if (own) return own;
    const source = sanitizeFileName(fileName, layoutInfo.sourceDir);
    if (fs.existsSync(source)) return source;
    const enabledPath = layoutInfo.enabledDir && sanitizeFileName(fileName, layoutInfo.enabledDir);
    if (enabledPath && fs.existsSync(enabledPath)) return enabledPath;
    throw new Error(`Config not found: ${fileName}`);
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

    let ownFiles = new Set();
    if (layoutInfo.layout === 'debian' && fs.existsSync(layoutInfo.enabledDir)) {
        ownFiles = new Set(fs.readdirSync(layoutInfo.enabledDir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name));
    }

    for (const fileName of entries) {
        if (isReservedFile(fileName)) continue;
        const filePath = path.join(ownFiles.has(fileName) ? layoutInfo.enabledDir : layoutInfo.sourceDir, fileName);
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
            if (isReservedFile(fileName) || vhosts.some(v => v.fileName === fileName)) continue;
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
    const filePath = configFile(layoutInfo, file_name);
    return {
        content: fs.readFileSync(filePath, 'utf8'),
        path: filePath,
        enabled: isEnabled(layoutInfo, file_name),
    };
}

async function saveVhost({ file_name, content }) {
    const layoutInfo = detectLayout();
    const filePath = configFile(layoutInfo, file_name);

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

/** Validate the fields that flow into generated nginx config content. */
function validateVhostFields({ domains, port, doc_root }) {
    if (domains !== undefined && domains !== null) {
        const list = Array.isArray(domains) ? domains : String(domains).split(/\s+/);
        for (const d of list.map((x) => String(x).trim()).filter(Boolean)) {
            // Allow public domains plus the nginx catch-all "_".
            if (d !== '_' && !DOMAIN_RE.test(d)) {
                throw new Error(`Invalid domain in vhost: ${d}`);
            }
        }
    }
    if (port !== undefined && port !== null && port !== '') {
        const p = Number(port);
        if (!Number.isInteger(p) || p < 1 || p > 65535) {
            throw new Error(`Invalid port: ${port}`);
        }
    }
    if (doc_root !== undefined && doc_root !== null && doc_root !== '') {
        // Absolute path, no newlines or nginx directive terminators that could
        // break out of the `root ...;` line in the generated config.
        if (!path.isAbsolute(String(doc_root)) || /[;{}\n\r]/.test(String(doc_root))) {
            throw new Error(`Invalid document root: ${doc_root}`);
        }
    }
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

    validateVhostFields({ domains, port, doc_root });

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
        await run('sudo', ['ln', '-sf', filePath, enabledPath]);
    }

    try {
        await testAndReload();
    } catch (err) {
        if (enabledPath) await run('sudo', ['rm', '-f', enabledPath]);
        await run('sudo', ['rm', '-f', filePath]);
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
    const own = enabledFile(layoutInfo, file_name);
    const ownBackup = own && readIfExists(own);
    const linked = !own && enabledPath && fs.existsSync(enabledPath);
    if (enabledPath) await run('sudo', ['rm', '-f', enabledPath]);
    await run('sudo', ['rm', '-f', filePath]);

    try {
        await testAndReload();
    } catch (err) {
        // e.g. another config includes this file — put everything back, or
        // the site would be off although the delete failed.
        if (backup !== null) await sudoWrite(filePath, backup);
        if (own) await sudoWrite(own, ownBackup);
        else if (linked) await run('sudo', ['ln', '-sf', filePath, enabledPath]);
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
    // Already on. Never put a link over a file that nginx is using.
    if (fs.existsSync(enabledPath)) return { success: true };
    if (!fs.existsSync(filePath)) {
        throw new Error(`Config not found: ${file_name}`);
    }

    await run('sudo', ['ln', '-sf', filePath, enabledPath]);
    try {
        await testAndReload();
    } catch (err) {
        await run('sudo', ['rm', '-f', enabledPath]);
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

    // A link is removed. A file of its own moves to sites-available, where it
    // can be enabled again: removing it would delete the config for good.
    const filePath = sanitizeFileName(file_name, layoutInfo.sourceDir);
    if (enabledFile(layoutInfo, file_name)) await run('sudo', ['mv', enabledPath, filePath]);
    else await run('sudo', ['rm', '-f', enabledPath]);
    try {
        await testAndReload();
    } catch (err) {
        await run('sudo', ['ln', '-sf', filePath, enabledPath]);
        throw err;
    }
    return { success: true };
}

async function nginxStatus() {
    const { stdout } = await run(
        'systemctl',
        ['show', 'nginx', '--no-pager', '--property=ActiveState,SubState,MainPID,ExecMainStartTimestamp'],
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
        const { stderr } = await run('nginx', ['-v'], { timeout: 5000 });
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
        await run('certbot', ['--version'], { timeout: 10000 });
    } catch (e) {
        await run('sudo', ['apt-get', 'update'], { timeout: 180000 });
        await run('sudo', ['apt-get', 'install', '-y', 'certbot', 'python3-certbot-nginx'], { timeout: 180000 });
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

    // argv array (no shell): each domain becomes its own -d token, email is a
    // single argument — no string interpolation into a shell command line.
    const domainArgs = clean.flatMap((d) => ['-d', d]);
    const args = ['certbot', '--nginx', ...domainArgs, '--non-interactive', '--agree-tos', '-m', email, '--redirect'];
    try {
        const { stdout, stderr } = await run('sudo', args, { timeout: 110000 });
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
        if (isReservedFile(payload.file_name)) {
            throw new Error('This file is managed by Proplay (MCP auth) and cannot be opened here.');
        }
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

module.exports = { handleVhost, sanitizeFileName, isReservedFile };
