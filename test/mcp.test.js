'use strict';

// Run with: cd agent && npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const mcp = require('../mcp');
const { generateNginxConfig, carryOverVhost } = require('../nginx');
const { isValidSiteName } = require('../site-manager');
const { defaultBuildCmd } = require('../build-plan');
const { isReservedFile } = require('../vhost-manager');

const TOKEN = `Bearer pmcp_${'a'.repeat(43)}`;

test('bearer snippet rejects every request without the exact header', () => {
    const out = mcp.renderMcpAuth({ mode: 'bearer', authorization: TOKEN });
    assert.match(out, new RegExp(`if \\(\\$http_authorization != "${TOKEN}"\\)`));
    assert.match(out, /return 401;/);
    assert.match(out, /WWW-Authenticate 'Bearer realm="mcp"'/);
});

test('auth snippet is fail-closed', () => {
    // No settings at all: locked, not open.
    const locked = mcp.renderMcpAuth(null);
    assert.match(locked, /^return 401;$/m);
    assert.doesNotMatch(locked, /^if /m);
    // Only an explicit "none" turns the check off.
    assert.doesNotMatch(mcp.renderMcpAuth({ mode: 'none' }), /return 401/);
    // A token that could break out of the quoted string is refused, not rendered.
    for (const bad of ['Bearer pmcp_x', 'Bearer pmcp_' + 'a'.repeat(40) + '"; return 200; #', 'Basic abc', '']) {
        assert.throws(() => mcp.renderMcpAuth({ mode: 'bearer', authorization: bad }), /Invalid MCP bearer token/);
    }
});

test('python start command binds loopback and serves /mcp', () => {
    const cmd = mcp.defaultStartCmd({ runtime: 'python', entry: 'src/server.py:mcp', port: 3005 });
    assert.equal(cmd, '.venv/bin/fastmcp run src/server.py:mcp --transport http --host 127.0.0.1 --port 3005 --path /mcp --no-banner');
    assert.match(mcp.defaultStartCmd({ runtime: 'python', entry: null, port: 3005 }), / server\.py /);
    assert.equal(mcp.defaultStartCmd({ runtime: 'node', port: 3005 }), 'npm start');
});

test('entry points with shell or path tricks are refused', () => {
    for (const bad of ['../x.py', 'a.py; rm -rf /', 'a.py:obj extra', '$(id).py', 'a.py:1bad', '/abs.py', 'x/../../y.py']) {
        assert.throws(() => mcp.validateEntry(bad), /Invalid MCP entry point/, bad);
    }
    assert.equal(mcp.validateEntry('pkg/server.py:app'), 'pkg/server.py:app');
});

test('runtime: configured wins, else detected from project files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-rt-'));
    try {
        assert.equal(mcp.resolveRuntime(undefined, dir), 'python'); // empty dir: default
        fs.writeFileSync(path.join(dir, 'package.json'), '{}');
        assert.equal(mcp.resolveRuntime(undefined, dir), 'node');
        fs.writeFileSync(path.join(dir, 'pyproject.toml'), '');
        assert.equal(mcp.resolveRuntime(undefined, dir), 'python');
        assert.equal(mcp.resolveRuntime('node', dir), 'node');
        assert.equal(mcp.resolveRuntime('ruby', dir), 'python');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('uv install uses --frozen only with a lockfile', () => {
    assert.match(mcp.uvSyncCmd(true), /"\$UV" sync --frozen$/);
    assert.match(mcp.uvSyncCmd(false), /"\$UV" sync$/);
});

test('MCP build: node builds if it can, python does not', () => {
    assert.equal(defaultBuildCmd('MCP_SERVER', 'pnpm'), 'pnpm run --if-present build');
    assert.equal(defaultBuildCmd('MCP_SERVER', 'npm'), 'npm run build --if-present');
    assert.equal(defaultBuildCmd('MCP_SERVER', 'uv'), null);
    assert.equal(defaultBuildCmd('MCP_SERVER', 'pip'), null);
});

test('MCP vhost includes the auth snippet and does not buffer', () => {
    const conf = generateNginxConfig({
        site_name: 'tools.example.com', framework: 'MCP_SERVER', port: 3005,
        domain: 'tools.example.com', base_path: '/var/www/tools.example.com',
        ssl_enabled: false, mcp_auth_path: '/etc/nginx/sites-available/tools.example.com.mcp-auth',
    });
    assert.match(conf, /include \/etc\/nginx\/sites-available\/tools\.example\.com\.mcp-auth;/);
    assert.match(conf, /proxy_pass http:\/\/127\.0\.0\.1:3005;/);
    assert.match(conf, /proxy_buffering off;/);
    assert.match(conf, /proxy_read_timeout 3600s;/);
});

test('MCP vhost refuses to render without a safe auth snippet path', () => {
    const base = { site_name: 's', framework: 'MCP_SERVER', port: 3005, domain: 'a.example.com' };
    assert.throws(() => generateNginxConfig(base), /auth snippet path/);
    assert.throws(() => generateNginxConfig({ ...base, mcp_auth_path: 'relative.mcp-auth' }), /auth snippet path/);
    assert.throws(() => generateNginxConfig({ ...base, mcp_auth_path: '/x; return 200' }), /auth snippet path/);
});

test('vhost manager never exposes auth snippets', () => {
    assert.equal(isReservedFile('tools.example.com.mcp-auth'), true);
    assert.equal(isReservedFile('tools.example.com.conf'), false);
    assert.equal(isReservedFile(undefined), false);
});

test('a vhost replaced on a switch to MCP keeps its SSL and redirects', () => {
    const redirects = [{ from: '/old', to: '/new', type: 301 }, { from: '/a', to: '/b', type: 302 }];
    const base = { site_name: 'a.example.com', framework: 'EXPRESS', port: 3005, domain: 'a.example.com' };
    assert.deepEqual(carryOverVhost(generateNginxConfig({ ...base, ssl_enabled: true, redirects })), { ssl_enabled: true, redirects });
    assert.deepEqual(carryOverVhost(generateNginxConfig({ ...base, ssl_enabled: false })), { ssl_enabled: false, redirects: [] });
});

test('site deletion accepts domain names but not paths', () => {
    assert.equal(isValidSiteName('tools.example.com'), true);
    for (const bad of ['../etc', 'a/b', '..', 'a..b', '-rf', '', null]) assert.equal(isValidSiteName(bad), false);
});

test('PM2 start: one instance on loopback with the site .env', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-pm2-'));
    const oldPath = process.env.PATH;
    try {
        const out = path.join(dir, 'out');
        fs.writeFileSync(path.join(dir, 'pm2'), `#!/bin/sh\n[ "$1" = start ] && printf '%s\\n' "$HOST" "$PORT" "$API_KEY" "$*" > ${out}\nexit 0\n`, { mode: 0o755 });
        fs.writeFileSync(path.join(dir, 'pyproject.toml'), '');
        fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=abc\nHOST=0.0.0.0\nPORT=9\n');
        process.env.PATH = `${dir}:${oldPath}`;
        // processEnv rebuilds PATH for the child; execFile resolves pm2 from it.
        await require('../pm2-manager').startOrRestartPM2({
            site_id: 's', site_name: 'a.example.com', framework: 'MCP_SERVER', port: 3005,
            pm2_instances: 'max', project_dir: dir, mcp_entry: 'server.py:mcp',
        }, () => {});
        const [host, port, key, args] = fs.readFileSync(out, 'utf8').split('\n');
        assert.deepEqual([host, port, key], ['127.0.0.1', '3005', 'abc']);
        assert.match(args, /exec \.venv\/bin\/fastmcp run server\.py:mcp .*--host 127\.0\.0\.1 --port 3005/);
        assert.match(args, /-i 1$/);
    } finally {
        process.env.PATH = oldPath;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function nginxBin() {
    for (const p of ['/usr/sbin/nginx', '/usr/bin/nginx']) if (fs.existsSync(p)) return p;
    return null;
}

test('generated MCP vhost + every snippet variant pass nginx -t', { skip: !nginxBin() && 'nginx not installed' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-nginx-'));
    try {
        const variants = {
            bearer: mcp.renderMcpAuth({ mode: 'bearer', authorization: TOKEN }),
            none: mcp.renderMcpAuth({ mode: 'none' }),
            locked: mcp.renderMcpAuth(null),
        };
        for (const [name, snippet] of Object.entries(variants)) {
            const snippetPath = path.join(dir, `${name}.mcp-auth`);
            fs.writeFileSync(snippetPath, snippet);
            const vhost = generateNginxConfig({
                site_name: 'tools.example.com', framework: 'MCP_SERVER', port: 3005,
                domain: 'tools.example.com', ssl_enabled: false, mcp_auth_path: snippetPath,
            }).replace(/access_log \S+;/, `access_log ${dir}/a.log;`).replace(/error_log \S+;/, `error_log ${dir}/e.log;`)
                .replace('listen 80;', 'listen 127.0.0.1:18099;'); // nginx -t binds; 80 needs root
            const conf = path.join(dir, `${name}.conf`);
            fs.writeFileSync(conf, `pid ${dir}/n.pid;\nerror_log ${dir}/e.log;\nevents {}\nhttp {\n${vhost}\n}\n`);
            execFileSync(nginxBin(), ['-t', '-q', '-p', dir, '-c', conf], { stdio: 'pipe' });
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
