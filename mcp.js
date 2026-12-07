'use strict';

/**
 * MCP_SERVER sites: a Model Context Protocol server over Streamable HTTP,
 * written with FastMCP (Python) or the MCP TypeScript SDK (Node).
 *
 * Two concerns live here:
 *
 * 1. Runtime defaults: which language the repo is, how its Python
 *    dependencies are installed (uv for pyproject.toml), and the default
 *    start command. The process always binds 127.0.0.1: the bearer check
 *    happens in nginx, so a server reachable on a public port would bypass it.
 *
 * 2. Bearer auth in nginx. The check is an `if` block in a per-site snippet
 *    that the MCP vhost includes. The snippet is kept apart from the vhost so
 *    the token is not in the world-readable site config, and so rotating it
 *    rewrites one small file instead of the whole vhost. It is written mode
 *    0600 into sites-available (or conf.d on a conf.d-only layout): both are
 *    paths the agent's sudoers allowlist can `mv` into, and nginx never
 *    auto-includes a `*.mcp-auth` file from either.
 *
 * The auth is fail-closed: if the snippet is missing when a vhost is
 * generated, a "locked" snippet that answers 401 to everything is written,
 * never an open one.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { sanitizeFileName } = require('./vhost-manager');

const execFileAsync = promisify(execFile);

const NGINX_CONF_DIR = process.env.NGINX_CONF_DIR || '/etc/nginx/sites-enabled';

/** The path the MCP endpoint is served on, matching FastMCP's default. */
const MCP_PATH = '/mcp';

const MCP_AUTH_SUFFIX = '.mcp-auth';

/**
 * "Bearer pmcp_<base64url>": the exact Authorization header value nginx
 * compares against. The character set leaves no way to close the quoted
 * nginx string or start a new directive.
 */
const AUTHORIZATION_RE = /^Bearer pmcp_[A-Za-z0-9_-]{32,128}$/;

/** "server.py", "src/app/server.py:mcp", "pkg.module:app". No "..", no shell syntax. */
const ENTRY_RE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*(:[A-Za-z_][A-Za-z0-9_]*)?$/;

const RUNTIMES = ['python', 'node'];

function isPythonProject(dir) {
    return ['pyproject.toml', 'requirements.txt'].some((f) => fs.existsSync(path.join(dir, f)));
}

/**
 * The runtime of an MCP site: the configured one, else detected from the
 * project files. Python wins a tie because a FastMCP repo with a package.json
 * for tooling is more common than a Node server with a pyproject.toml.
 */
function resolveRuntime(configured, projectDir) {
    if (RUNTIMES.includes(configured)) return configured;
    if (projectDir && isPythonProject(projectDir)) return 'python';
    if (projectDir && fs.existsSync(path.join(projectDir, 'package.json'))) return 'node';
    return 'python';
}

function validateEntry(entry) {
    if (entry == null || entry === '') return 'server.py';
    if (typeof entry !== 'string' || !ENTRY_RE.test(entry) || entry.split(/[/:]/).includes('..')) {
        throw new Error(`Invalid MCP entry point: ${entry}`);
    }
    return entry;
}

/**
 * The start command when the site has none of its own.
 * Python: FastMCP's own CLI serves the object over Streamable HTTP at /mcp.
 * Node: the TS SDK has no runner, so the app's `start` script owns listen();
 * PM2 passes PORT and HOST=127.0.0.1 for it to read.
 */
function defaultStartCmd({ runtime, entry, port }) {
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Invalid port: ${port}`);
    if (runtime === 'node') return 'npm start';
    return `.venv/bin/fastmcp run ${validateEntry(entry)} --transport http --host 127.0.0.1 --port ${p} --path ${MCP_PATH} --no-banner`;
}

/**
 * Shell snippet that creates a venv at `dir` (a shell word, e.g. .venv or
 * "$HOME/x"). Ubuntu and Debian ship python3 without the venv module, so a
 * first failure installs python3-venv (allowed by the agent's sudoers
 * `apt-get install -y *` rule; -n so it fails instead of prompting) and
 * retries once. The half-made directory a failed attempt leaves is removed.
 */
function venvCmd(dir) {
    return `{ python3 -m venv ${dir} 2>/dev/null || { rm -rf ${dir}; echo "python3-venv is missing; installing it"; `
        + `sudo -n apt-get install -y python3-venv && python3 -m venv ${dir}; }; }`;
}

/**
 * Shell snippet that installs a pyproject.toml project into ./.venv with uv.
 * uv is used from PATH when present; otherwise it is bootstrapped once into
 * ~/.proplay/uv with pip, so no curl|sh and no change to the server
 * provisioning are needed. `--frozen` keeps a committed uv.lock authoritative.
 */
function uvSyncCmd(hasLock) {
    return 'UV="$(command -v uv || echo "$HOME/.proplay/uv/bin/uv")"'
        + ` && { [ -x "$UV" ] || { ${venvCmd('"$HOME/.proplay/uv"')} && "$HOME/.proplay/uv/bin/pip" install --quiet uv; }; }`
        + ` && "$UV" sync${hasLock ? ' --frozen' : ''}`;
}

/** requirements.txt projects: a plain venv + pip, as FASTAPI sites always did. */
function pipInstallCmd() {
    return `${venvCmd('.venv')} && .venv/bin/pip install -r requirements.txt`;
}

// ---------------------------------------------------------------------------
// nginx bearer auth
// ---------------------------------------------------------------------------

/** Where the snippet lives: beside the vhost, never in an auto-included dir. */
function mcpAuthDir() {
    const available = NGINX_CONF_DIR.replace(/sites-enabled\/?$/, 'sites-available');
    if (available !== NGINX_CONF_DIR && fs.existsSync(available)) return available;
    return path.join(path.dirname(NGINX_CONF_DIR), 'conf.d');
}

function mcpAuthPath(siteName) {
    return sanitizeFileName(`${siteName}${MCP_AUTH_SUFFIX}`, mcpAuthDir());
}

function isMcpAuthFile(fileName) {
    return typeof fileName === 'string' && fileName.endsWith(MCP_AUTH_SUFFIX);
}

/**
 * The snippet's text.
 *   { mode: 'bearer', authorization }  -> 401 unless the header matches
 *   { mode: 'none' }                   -> no check (the owner chose it)
 *   anything else                      -> locked: 401 for every request
 */
function renderMcpAuth(auth) {
    const head = '# Managed by Proplay: MCP endpoint auth. Do not edit; rotate the token in the panel.\n';
    if (auth && auth.mode === 'none') {
        return `${head}# Auth is off for this site.\n`;
    }
    if (auth && auth.mode === 'bearer' && AUTHORIZATION_RE.test(auth.authorization || '')) {
        return `${head}if ($http_authorization != "${auth.authorization}") {
    add_header WWW-Authenticate 'Bearer realm="mcp"' always;
    return 401;
}
`;
    }
    if (auth && auth.mode === 'bearer') throw new Error('Invalid MCP bearer token');
    return `${head}# Locked: no auth settings were sent yet. Redeploy or save the MCP settings.
add_header WWW-Authenticate 'Bearer realm="mcp"' always;
return 401;
`;
}

async function sudoMove(src, dest) {
    await execFileAsync('sudo', ['mv', src, dest]);
}

/**
 * Write the snippet with mode 0600. Returns the previous content (or null)
 * so a caller can put it back if `nginx -t` then fails.
 */
async function writeMcpAuth(siteName, auth) {
    const dest = mcpAuthPath(siteName);
    const content = renderMcpAuth(auth);
    let previous = null;
    try { previous = fs.readFileSync(dest, 'utf8'); } catch (e) { /* first write */ }
    const tmp = path.join(os.tmpdir(), `mcp-auth-${crypto.randomBytes(8).toString('hex')}`);
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    try {
        await sudoMove(tmp, dest);
    } finally {
        try { fs.rmSync(tmp, { force: true }); } catch (e) { /* moved */ }
    }
    return { path: dest, previous };
}

/** Write the snippet when auth settings came with the task, else make sure one exists (locked). */
async function prepareMcpAuth(siteName, auth) {
    if (auth) return writeMcpAuth(siteName, auth);
    const dest = mcpAuthPath(siteName);
    if (fs.existsSync(dest)) return { path: dest, previous: null };
    return writeMcpAuth(siteName, null);
}

/** Delete a removed site's token file, and the stored vhost copy that includes it. */
async function removeMcpAuth(siteName) {
    const dest = mcpAuthPath(siteName);
    if (!fs.existsSync(dest)) return;
    if (fs.existsSync(path.join(NGINX_CONF_DIR, `${siteName}.conf`))) {
        throw new Error(`${siteName}.conf is still enabled; keeping its MCP auth file`);
    }
    const stored = path.join(mcpAuthDir(), `${siteName}.conf`);
    if (fs.existsSync(stored)) await execFileAsync('sudo', ['rm', '-f', stored]);
    await execFileAsync('sudo', ['rm', '-f', dest]);
}

async function testAndReload() {
    await execFileAsync('sudo', ['nginx', '-t']);
    await execFileAsync('sudo', ['systemctl', 'reload', 'nginx']);
}

/**
 * MCP_AUTH_SET: switch auth mode or rotate the token without touching the
 * vhost. A snippet that fails `nginx -t` is rolled back.
 */
async function handleMcpAuthSet(task, socket) {
    const { task_id, payload = {} } = task;
    try {
        const { site_name, mcp_auth } = payload;
        if (!mcp_auth) throw new Error('mcp_auth is required');
        const { path: dest, previous } = await writeMcpAuth(site_name, mcp_auth);
        try {
            await testAndReload();
        } catch (err) {
            if (previous !== null) {
                const tmp = path.join(os.tmpdir(), `mcp-auth-${crypto.randomBytes(8).toString('hex')}`);
                fs.writeFileSync(tmp, previous, { mode: 0o600 });
                await sudoMove(tmp, dest).catch(() => {});
            }
            throw err;
        }
        socket.emit('nginx:response', { task_id, success: true });
    } catch (err) {
        socket.emit('nginx:response', { task_id, error: err.message });
    }
}

module.exports = {
    MCP_PATH,
    resolveRuntime,
    validateEntry,
    defaultStartCmd,
    venvCmd,
    uvSyncCmd,
    pipInstallCmd,
    mcpAuthPath,
    isMcpAuthFile,
    renderMcpAuth,
    prepareMcpAuth,
    removeMcpAuth,
    handleMcpAuthSet,
};
