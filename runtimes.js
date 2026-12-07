'use strict';

/**
 * Native (non-Node, non-PHP) application runtimes: Python, Go and Rust.
 *
 * Each runtime owns three things a deploy needs:
 *   prepare      — toolchain check (installing it into the agent user's home
 *                  when missing), dependency install and build, inside the
 *                  release so every release is self-contained and a rollback
 *                  just repoints `current`
 *   start        — the command PM2 runs when the site has no start command
 *   process env  — what that command needs on PATH, plus the site's .env
 *
 * Detection helpers are pure (they only read files) so they are unit-tested
 * without a toolchain. Every command that reaches a process is an argv array
 * or a literal assembled from validated values, never raw operator input:
 * the operator's own build/start commands are run as they wrote them, the
 * same way every other framework runs them.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const RUNTIME_BY_FRAMEWORK = {
    PYTHON: 'python',
    FASTAPI: 'python',
    GO: 'go',
    RUST: 'rust',
};

/** 'python' | 'go' | 'rust' | null */
function runtimeOf(framework) {
    return RUNTIME_BY_FRAMEWORK[framework] || null;
}

/** Where the built Go/Rust binary is placed, relative to the project dir. */
const BINARY_REL = path.join('.proplay', 'app');

const AUTO_INSTALL = process.env.PROPLAY_AUTO_INSTALL_TOOLCHAINS !== '0';

// ---------------------------------------------------------------------------
// PATH handling
// ---------------------------------------------------------------------------

/**
 * Toolchain locations a login shell would have on PATH but a daemon started
 * by PM2/systemd usually does not: rustup's ~/.cargo/bin, the Go tarball
 * locations, and ~/.local/bin (pip --user, uv, poetry, pipx).
 */
function toolchainDirs(home = os.homedir()) {
    return [
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.local', 'go', 'bin'),
        '/usr/local/go/bin',
        path.join(home, 'go', 'bin'),
        path.join(home, '.local', 'bin'),
    ];
}

/** PATH with `front` dirs first, then the toolchain dirs, then the existing PATH, deduplicated. */
function buildPath(front = [], basePath = process.env.PATH || '', home) {
    const seen = new Set();
    const out = [];
    for (const dir of [...front, ...toolchainDirs(home), ...basePath.split(path.delimiter)]) {
        if (dir && !seen.has(dir)) {
            seen.add(dir);
            out.push(dir);
        }
    }
    return out.join(path.delimiter);
}

/** `command -v` without a shell: the first executable `cmd` on PATH, or null. */
function which(cmd, envPath = buildPath()) {
    for (const dir of envPath.split(path.delimiter)) {
        if (!dir) continue;
        const candidate = path.join(dir, cmd);
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            if (fs.statSync(candidate).isFile()) return candidate;
        } catch { /* not here */ }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Small file helpers
// ---------------------------------------------------------------------------

function exists(dir, rel) {
    return fs.existsSync(path.join(dir, rel));
}

function readText(dir, rel) {
    try {
        return fs.readFileSync(path.join(dir, rel), 'utf8');
    } catch {
        return null;
    }
}

function listDir(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return [];
    }
}

/** Parse a .env file into an object. Never throws; a missing file is {}. */
function readDotEnv(file) {
    try {
        const dotenv = require('dotenv');
        return dotenv.parse(fs.readFileSync(file));
    } catch {
        return {};
    }
}

/** 'max' → CPU count, a number → that number, anything else → 1. */
function workerCount(instances) {
    if (instances === 'max') return Math.max(1, os.cpus().length);
    const n = parseInt(instances, 10);
    return Number.isInteger(n) && n > 0 ? Math.min(n, 64) : 1;
}

// ---------------------------------------------------------------------------
// Python detection (pure)
// ---------------------------------------------------------------------------

/** Lower-cased text of every dependency manifest in the project. */
function pythonDependencyText(projectDir) {
    return ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py', 'setup.cfg']
        .map((f) => readText(projectDir, f) || '')
        .join('\n')
        .toLowerCase();
}

function hasPythonDep(depText, name) {
    // Matches `fastapi`, `fastapi==0.110`, `"fastapi>=0.1"`, `fastapi[all]`,
    // `fastapi = "^0.110"` but not `fastapi-users` alone.
    const re = new RegExp(`(^|[\\s"'\\[,])${name.replace(/[-_.]/g, '[-_.]')}(?=$|[\\s"'\\[\\]<>=!~;,@])`, 'm');
    return re.test(depText);
}

/**
 * How to install a Python project's dependencies into its .venv.
 * Returns { kind, files } where kind is one of
 *   uv | poetry | requirements | pipenv | pyproject | none
 * `available` says which optional tools are on PATH ({ uv, poetry }).
 */
function detectPythonInstall(projectDir, available = {}) {
    if (exists(projectDir, 'uv.lock') && available.uv) return { kind: 'uv' };
    if (exists(projectDir, 'poetry.lock') && available.poetry) return { kind: 'poetry' };
    if (exists(projectDir, 'requirements.txt')) return { kind: 'requirements' };
    if (exists(projectDir, 'Pipfile')) return { kind: 'pipenv' };
    if (exists(projectDir, 'pyproject.toml') || exists(projectDir, 'setup.py')) return { kind: 'pyproject' };
    return { kind: 'none' };
}

const ASGI_FACTORY_RE = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(?:fastapi\.)?(FastAPI|Starlette|Litestar|Quart|Sanic)\s*\(/m;
const WSGI_FACTORY_RE = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*(?:flask\.)?(Flask|Bottle|Falcon|falcon\.App|App)\s*\(/m;

const PY_ENTRY_CANDIDATES = [
    'main.py', 'app.py', 'server.py', 'asgi.py', 'wsgi.py', 'api.py', 'run.py',
    'app/main.py', 'app/app.py', 'app/__init__.py',
    'src/main.py', 'src/app.py', 'src/app/main.py',
    'api/main.py', 'backend/main.py',
];

function moduleName(rel) {
    return rel.replace(/\.py$/, '').replace(/\/__init__$/, '').split('/').join('.');
}

/** First candidate file that defines an app object matching `re`, as { module, variable }. */
function findAppObject(projectDir, re) {
    for (const rel of PY_ENTRY_CANDIDATES) {
        const src = readText(projectDir, rel);
        if (!src) continue;
        const m = src.match(re);
        if (m) return { module: moduleName(rel), variable: m[1], file: rel, kind: m[2] };
    }
    return null;
}

/** Django's settings package: the directory holding wsgi.py next to manage.py. */
function findDjangoWsgi(projectDir) {
    for (const entry of listDir(projectDir)) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (exists(projectDir, path.join(entry.name, 'wsgi.py'))) return `${entry.name}.wsgi`;
    }
    return null;
}

/**
 * The command PM2 should run for a Python project with no start command of
 * its own, and the server package it needs in the venv.
 *
 * `$PORT` is expanded by the shell PM2 wraps the command in, so the app
 * always binds the port Nginx proxies to. It listens on 127.0.0.1 only:
 * Nginx is the public entry point.
 *
 * Returns { cmd, serverPackage, description } or null when nothing runnable
 * was found.
 */
function detectPythonStart(projectDir, { framework, workers = 1 } = {}) {
    const deps = pythonDependencyText(projectDir);
    const w = Math.max(1, workers);

    // Django: manage.py + <settings package>/wsgi.py.
    if (exists(projectDir, 'manage.py') && framework !== 'FASTAPI') {
        const wsgi = findDjangoWsgi(projectDir);
        if (wsgi) {
            return {
                cmd: `.venv/bin/gunicorn ${wsgi}:application --bind 127.0.0.1:$PORT --workers ${w} --access-logfile -`,
                serverPackage: 'gunicorn',
                description: `Django (${wsgi})`,
            };
        }
    }

    const isAsgiProject = framework === 'FASTAPI'
        || ['fastapi', 'starlette', 'litestar', 'quart', 'sanic'].some((d) => hasPythonDep(deps, d));
    const asgi = findAppObject(projectDir, ASGI_FACTORY_RE);
    if (asgi || isAsgiProject) {
        const target = asgi ? `${asgi.module}:${asgi.variable}` : 'main:app';
        return {
            cmd: `.venv/bin/uvicorn ${target} --host 127.0.0.1 --port $PORT --workers ${w} --proxy-headers --forwarded-allow-ips 127.0.0.1`,
            serverPackage: 'uvicorn',
            description: `ASGI app ${target}${asgi ? ` (${asgi.kind})` : ' (default — set a start command if your app lives elsewhere)'}`,
        };
    }

    const wsgiApp = findAppObject(projectDir, WSGI_FACTORY_RE);
    if (wsgiApp || ['flask', 'bottle', 'falcon'].some((d) => hasPythonDep(deps, d))) {
        const target = wsgiApp ? `${wsgiApp.module}:${wsgiApp.variable}` : 'app:app';
        return {
            cmd: `.venv/bin/gunicorn ${target} --bind 127.0.0.1:$PORT --workers ${w} --access-logfile -`,
            serverPackage: 'gunicorn',
            description: `WSGI app ${target}${wsgiApp ? ` (${wsgiApp.kind})` : ''}`,
        };
    }

    for (const rel of ['main.py', 'app.py', 'server.py', 'run.py']) {
        if (exists(projectDir, rel)) {
            return {
                cmd: `.venv/bin/python ${rel}`,
                serverPackage: null,
                description: `plain script ${rel} — it must listen on $PORT`,
            };
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Go detection (pure)
// ---------------------------------------------------------------------------

function dirHasMainPackage(dir) {
    for (const entry of listDir(dir)) {
        if (!entry.isFile() || !entry.name.endsWith('.go') || entry.name.endsWith('_test.go')) continue;
        const src = readText(dir, entry.name);
        if (src && /^\s*package\s+main\b/m.test(src)) return true;
    }
    return false;
}

function goModuleName(projectDir) {
    const mod = readText(projectDir, 'go.mod');
    const m = mod && mod.match(/^\s*module\s+(\S+)/m);
    return m ? m[1] : null;
}

/**
 * The package to `go build`: the project root when it is package main,
 * otherwise a cmd/<name> (or any first-level dir) holding package main.
 * With several candidates, the one named after the module wins, then common
 * server names. Returns { pkg, note } or null.
 */
function detectGoMainPackage(projectDir) {
    if (dirHasMainPackage(projectDir)) return { pkg: '.', note: 'package main at the project root' };

    const skip = new Set(['vendor', 'testdata', 'node_modules', 'internal', 'pkg', 'docs', 'scripts']);
    const candidates = [];
    const cmdDir = path.join(projectDir, 'cmd');
    for (const entry of listDir(cmdDir)) {
        if (entry.isDirectory() && dirHasMainPackage(path.join(cmdDir, entry.name))) {
            candidates.push({ pkg: `./cmd/${entry.name}`, name: entry.name });
        }
    }
    if (!candidates.length) {
        for (const entry of listDir(projectDir)) {
            if (!entry.isDirectory() || entry.name.startsWith('.') || skip.has(entry.name)) continue;
            if (dirHasMainPackage(path.join(projectDir, entry.name))) {
                candidates.push({ pkg: `./${entry.name}`, name: entry.name });
            }
        }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.name.localeCompare(b.name));

    const modBase = (goModuleName(projectDir) || '').split('/').pop();
    const preferred = ['server', 'api', 'app', 'web', 'main', 'http'];
    const pick = candidates.find((c) => c.name === modBase)
        || preferred.map((p) => candidates.find((c) => c.name === p)).find(Boolean)
        || candidates[0];
    const note = candidates.length > 1
        ? `building ${pick.pkg} (also found: ${candidates.filter((c) => c !== pick).map((c) => c.pkg).join(', ')} — set a build command to choose another)`
        : `building ${pick.pkg}`;
    return { pkg: pick.pkg, note };
}

// ---------------------------------------------------------------------------
// Rust detection (pure — works on `cargo metadata` output)
// ---------------------------------------------------------------------------

/**
 * Pick the binary target to build from `cargo metadata --no-deps` JSON.
 * Prefers the package whose manifest is the project's Cargo.toml (a
 * workspace root may have none), its `default-run`, a bin named after the
 * package, then the only bin. Returns { bin, pkg } or throws with the
 * choices when it cannot decide.
 */
function pickCargoBinary(metadata, projectDir) {
    const packages = (metadata && metadata.packages) || [];
    const rootManifest = path.join(projectDir, 'Cargo.toml');
    const binsOf = (p) => (p.targets || []).filter((t) => (t.kind || []).includes('bin')).map((t) => t.name);

    const root = packages.find((p) => path.resolve(p.manifest_path) === path.resolve(rootManifest));
    const ordered = root ? [root, ...packages.filter((p) => p !== root)] : packages;

    if (root) {
        const bins = binsOf(root);
        if (root.default_run && bins.includes(root.default_run)) return { bin: root.default_run, pkg: root.name };
        if (bins.includes(root.name)) return { bin: root.name, pkg: root.name };
        if (bins.length === 1) return { bin: bins[0], pkg: root.name };
    }

    const all = ordered.flatMap((p) => binsOf(p).map((bin) => ({ bin, pkg: p.name })));
    if (all.length === 1) return all[0];
    if (!all.length) throw new Error('No binary target found in Cargo.toml — a Rust site needs a [[bin]] or src/main.rs.');
    throw new Error(
        `Several binaries found (${all.map((b) => b.bin).join(', ')}). `
        + 'Set the build command to e.g. "cargo build --release --bin <name>" and the start command to "target/release/<name>", '
        + 'or set default-run in Cargo.toml.',
    );
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

/**
 * Run an argv command (no shell), streaming output to pushLog.
 * Resolves with the combined output; rejects with the exit code.
 */
function runArgv(argv, { cwd, env, pushLog, logLine, quiet = false } = {}) {
    return new Promise((resolve, reject) => {
        if (pushLog && !quiet) pushLog(`$ ${logLine || argv.join(' ')}`);
        const proc = spawn(argv[0], argv.slice(1), { cwd, env: env || process.env, shell: false });
        let out = '';
        const onData = (stream) => (d) => {
            const text = d.toString();
            out += text;
            if (out.length > 1024 * 1024) out = out.slice(-512 * 1024);
            const line = text.trimEnd();
            if (pushLog && !quiet && line.trim()) pushLog(line, stream);
        };
        proc.stdout.on('data', onData('stdout'));
        proc.stderr.on('data', onData('stderr'));
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) resolve(out);
            else {
                const err = new Error(`Command failed with exit code ${code}: ${logLine || argv.join(' ')}`);
                err.output = out;
                reject(err);
            }
        });
    });
}

/** Run an operator-supplied command line through bash, as every other framework's build_cmd runs. */
function runShell(cmd, opts) {
    return runArgv(['bash', '-c', cmd], { ...opts, logLine: cmd });
}

/** Resolves true once something accepts TCP connections on 127.0.0.1:port, false after timeoutMs. */
function waitForPort(port, timeoutMs = 15000, intervalMs = 500) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve) => {
        const attempt = () => {
            const sock = net.connect({ host: '127.0.0.1', port: Number(port) });
            sock.setTimeout(intervalMs);
            const retry = () => {
                sock.destroy();
                if (Date.now() >= deadline) resolve(false);
                else setTimeout(attempt, intervalMs);
            };
            sock.once('connect', () => { sock.destroy(); resolve(true); });
            sock.once('error', retry);
            sock.once('timeout', retry);
        };
        attempt();
    });
}

// ---------------------------------------------------------------------------
// Toolchains
// ---------------------------------------------------------------------------

function aptInstall(packages, ctx) {
    ctx.pushLog(`📦 Installing system packages: ${packages.join(' ')}`);
    return runArgv(['sudo', '-n', 'apt-get', 'install', '-y', ...packages], ctx);
}

async function ensurePython(ctx) {
    if (which('python3', ctx.env.PATH)) return;
    if (!AUTO_INSTALL) throw new Error('python3 is not installed on this server.');
    await aptInstall(['python3', 'python3-venv', 'python3-pip'], ctx).catch((e) => {
        throw new Error(`python3 is not installed and could not be installed automatically (${e.message}). Install python3 and python3-venv on the server.`);
    });
}

async function ensureVenv(projectDir, ctx) {
    const venvPython = path.join(projectDir, '.venv', 'bin', 'python');
    if (fs.existsSync(venvPython)) return;
    const uv = which('uv', ctx.env.PATH);
    if (uv && exists(projectDir, 'uv.lock')) return; // `uv sync` creates it
    ctx.pushLog('🐍 Creating virtualenv (.venv)...');
    try {
        await runArgv(['python3', '-m', 'venv', '.venv'], { ...ctx, cwd: projectDir });
    } catch (err) {
        // Debian/Ubuntu ship venv separately ("ensurepip is not available").
        fs.rmSync(path.join(projectDir, '.venv'), { recursive: true, force: true });
        if (!AUTO_INSTALL) throw err;
        ctx.pushLog('⚠️  python3 -m venv failed — installing python3-venv and retrying.', 'stderr');
        await aptInstall(['python3-venv'], ctx).catch(() => {
            throw new Error('Could not create a virtualenv: install the python3-venv package on the server (sudo apt-get install -y python3-venv).');
        });
        await runArgv(['python3', '-m', 'venv', '.venv'], { ...ctx, cwd: projectDir });
    }
}

/** argv that installs `pkgs` into the project venv (uv-made venvs have no pip). */
function venvPipArgv(projectDir, ctx, pkgs) {
    const venvPip = path.join(projectDir, '.venv', 'bin', 'pip');
    if (fs.existsSync(venvPip)) return [venvPip, 'install', ...pkgs];
    const uv = which('uv', ctx.env.PATH);
    if (uv) return [uv, 'pip', 'install', '--python', path.join(projectDir, '.venv', 'bin', 'python'), ...pkgs];
    return [path.join(projectDir, '.venv', 'bin', 'python'), '-m', 'pip', 'install', ...pkgs];
}

/**
 * A private (0700) scratch dir for a download that is then executed or
 * unpacked. A predictable name directly in the shared /tmp could be
 * pre-created or swapped by another local user before the agent runs it.
 */
async function withPrivateTmp(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-'));
    try {
        return await fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** sha256 of a file, hex. */
function sha256File(file) {
    return require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** The latest stable Go release for linux/<arch>: { version, filename, sha256 }. */
async function goLatestRelease(arch, ctx) {
    const raw = await runArgv(['curl', '-fsSL', 'https://go.dev/dl/?mode=json'], { ...ctx, quiet: true });
    const releases = JSON.parse(raw);
    for (const rel of releases) {
        if (!rel.stable || !/^go\d+\.\d+(\.\d+)?$/.test(rel.version)) continue;
        const file = (rel.files || []).find((f) => f.os === 'linux' && f.arch === arch && f.kind === 'archive');
        if (file && /^[a-f0-9]{64}$/.test(file.sha256) && /^[\w.-]+\.tar\.gz$/.test(file.filename)) {
            return { version: rel.version, filename: file.filename, sha256: file.sha256 };
        }
    }
    throw new Error(`No stable Go release found for linux/${arch}.`);
}

async function ensureGo(ctx) {
    if (which('go', ctx.env.PATH)) return;
    if (!AUTO_INSTALL) throw new Error('The Go toolchain is not installed on this server.');
    const arch = { x64: 'amd64', arm64: 'arm64', arm: 'armv6l' }[process.arch];
    if (!arch || process.platform !== 'linux') throw new Error(`Cannot auto-install Go for ${process.platform}/${process.arch} — install it on the server.`);
    const release = await goLatestRelease(arch, ctx);
    const localDir = path.join(os.homedir(), '.local');
    fs.mkdirSync(localDir, { recursive: true });
    ctx.pushLog(`⬇️  Go is not installed — installing ${release.version} into ${path.join(localDir, 'go')} (agent user only)...`);
    await withPrivateTmp(async (tmp) => {
        const tarball = path.join(tmp, release.filename);
        await runArgv(['curl', '-fsSL', '-o', tarball, `https://go.dev/dl/${release.filename}`], ctx);
        const actual = sha256File(tarball);
        if (actual !== release.sha256) {
            throw new Error(`Go download checksum mismatch (expected ${release.sha256}, got ${actual}) — not installing it.`);
        }
        fs.rmSync(path.join(localDir, 'go'), { recursive: true, force: true });
        await runArgv(['tar', '-C', localDir, '-xzf', tarball], ctx);
    });
    if (!which('go', ctx.env.PATH)) throw new Error('Go was downloaded but `go` is still not on PATH.');
}

async function ensureCargo(ctx) {
    if (!which('cc', ctx.env.PATH) && AUTO_INSTALL) {
        // rustc links through the system C toolchain; most crates with TLS
        // (openssl-sys) also want pkg-config and the OpenSSL headers.
        await aptInstall(['build-essential', 'pkg-config', 'libssl-dev'], ctx).catch((e) => {
            ctx.pushLog(`⚠️  Could not install a C toolchain (${e.message}); linking may fail.`, 'stderr');
        });
    }
    if (which('cargo', ctx.env.PATH)) return;
    if (!AUTO_INSTALL) throw new Error('The Rust toolchain (cargo) is not installed on this server.');
    ctx.pushLog('⬇️  Rust is not installed — installing the stable toolchain with rustup into ~/.cargo (agent user only)...');
    await withPrivateTmp(async (tmp) => {
        const script = path.join(tmp, 'rustup-init.sh');
        await runArgv(['curl', '--proto', '=https', '--tlsv1.2', '-sSf', '-o', script, 'https://sh.rustup.rs'], ctx);
        await runArgv(['sh', script, '-y', '--profile', 'minimal', '--no-modify-path', '--default-toolchain', 'stable'], ctx);
    });
    if (!which('cargo', ctx.env.PATH)) throw new Error('rustup finished but `cargo` is still not on PATH.');
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/** Env for build steps and the deploy script: toolchains on PATH, the venv active for Python. */
function buildEnv({ runtime, projectDir, sharedDir }) {
    const env = { ...process.env };
    const front = [];
    if (runtime === 'python') {
        front.push(path.join(projectDir, '.venv', 'bin'));
        env.VIRTUAL_ENV = path.join(projectDir, '.venv');
        env.PIP_DISABLE_PIP_VERSION_CHECK = '1';
        env.PYTHONDONTWRITEBYTECODE = '1';
        if (sharedDir) env.PIP_CACHE_DIR = path.join(sharedDir, '.cache', 'pip');
        // Poetry/pipenv put their env in the project's .venv — the one the
        // start command and PATH point at — instead of a cache dir.
        env.POETRY_VIRTUALENVS_IN_PROJECT = 'true';
        env.PIPENV_VENV_IN_PROJECT = '1';
        env.UV_PROJECT_ENVIRONMENT = '.venv';
    }
    if (runtime === 'rust' && sharedDir) {
        // One target dir per site, shared by its releases: incremental
        // builds stay fast and the release keeps only the copied binary.
        env.CARGO_TARGET_DIR = path.join(sharedDir, '.cache', 'cargo-target');
    }
    env.PATH = buildPath(front, process.env.PATH);
    return env;
}

/**
 * Env for the PM2 process: buildEnv plus the site's .env and PORT. The
 * site's port wins over a PORT in .env, because that is where Nginx proxies.
 */
function processEnv({ runtime, projectDir, port, pushLog }) {
    const env = buildEnv({ runtime, projectDir });
    const dotEnv = readDotEnv(path.join(projectDir, '.env'));
    if (dotEnv.PORT && String(dotEnv.PORT) !== String(port) && pushLog) {
        pushLog(`⚠️  .env sets PORT=${dotEnv.PORT}, but Nginx proxies to ${port}; the app gets PORT=${port}.`, 'stderr');
    }
    Object.assign(env, dotEnv);
    env.PATH = buildEnv({ runtime, projectDir }).PATH;
    if (runtime === 'python') env.PYTHONUNBUFFERED = '1';
    env.PORT = String(port);
    return env;
}

// ---------------------------------------------------------------------------
// prepare
// ---------------------------------------------------------------------------

async function preparePython({ framework, projectDir, startCmd, buildCmd, workers, ctx }) {
    await ensurePython(ctx);
    await ensureVenv(projectDir, ctx);

    const available = { uv: !!which('uv', ctx.env.PATH), poetry: !!which('poetry', ctx.env.PATH) };
    const plan = detectPythonInstall(projectDir, available);
    const cwdCtx = { ...ctx, cwd: projectDir };
    switch (plan.kind) {
        case 'uv':
            ctx.pushLog('📦 Installing dependencies with uv (uv.lock)...');
            await runArgv(['uv', 'sync', '--frozen', '--no-dev'], cwdCtx);
            break;
        case 'poetry':
            ctx.pushLog('📦 Installing dependencies with Poetry (poetry.lock)...');
            await runArgv(['poetry', 'install', '--no-root', '--only', 'main', '--no-interaction'], cwdCtx);
            break;
        case 'requirements':
            ctx.pushLog('📦 Installing dependencies (requirements.txt) into .venv...');
            await runArgv(venvPipArgv(projectDir, ctx, ['-r', 'requirements.txt']), { ...cwdCtx, logLine: 'pip install -r requirements.txt' });
            break;
        case 'pipenv':
            ctx.pushLog('📦 Installing dependencies (Pipfile) into .venv...');
            await runArgv(venvPipArgv(projectDir, ctx, ['pipenv']), { ...cwdCtx, logLine: 'pip install pipenv' });
            {
                // --system with the venv first on PATH installs into the venv.
                const args = ['install', '--system', ...(exists(projectDir, 'Pipfile.lock') ? ['--deploy'] : [])];
                await runArgv([path.join(projectDir, '.venv', 'bin', 'pipenv'), ...args], { ...cwdCtx, logLine: `pipenv ${args.join(' ')}` });
            }
            break;
        case 'pyproject':
            ctx.pushLog('📦 Installing the project (pyproject.toml / setup.py) into .venv...');
            await runArgv(venvPipArgv(projectDir, ctx, ['.']), { ...cwdCtx, logLine: 'pip install .' });
            break;
        default:
            ctx.pushLog('⚠️  No requirements.txt, pyproject.toml or Pipfile found — skipping dependency install.', 'stderr');
    }

    if (!startCmd) {
        const start = detectPythonStart(projectDir, { framework, workers });
        if (start && start.serverPackage && !exists(projectDir, path.join('.venv', 'bin', start.serverPackage))) {
            ctx.pushLog(`📦 ${start.serverPackage} is not in your dependencies — installing it into .venv to serve the app.`);
            await runArgv(venvPipArgv(projectDir, ctx, [start.serverPackage]), { ...cwdCtx, logLine: `pip install ${start.serverPackage}` });
        }
    }

    if (buildCmd) {
        ctx.pushLog(`🔨 Running build command (${buildCmd})...`);
        await runShell(buildCmd, cwdCtx);
    }
}

async function prepareGo({ projectDir, buildCmd, ctx }) {
    if (!exists(projectDir, 'go.mod')) {
        throw new Error('No go.mod found in the project directory — set the root folder to your Go module.');
    }
    await ensureGo(ctx);
    const cwdCtx = { ...ctx, cwd: projectDir };
    await runArgv(['go', 'version'], cwdCtx);

    if (buildCmd) {
        ctx.pushLog(`🔨 Running build command (${buildCmd})...`);
        await runShell(buildCmd, cwdCtx);
        return;
    }
    const main = detectGoMainPackage(projectDir);
    if (!main) {
        throw new Error('No package main found (looked in the project root, cmd/* and first-level folders). Set a build command such as "go build -o .proplay/app ./path/to/main".');
    }
    ctx.pushLog(`🔨 Go: ${main.note}`);
    fs.mkdirSync(path.join(projectDir, '.proplay'), { recursive: true });
    await runArgv(['go', 'mod', 'download'], cwdCtx);
    await runArgv(['go', 'build', '-trimpath', '-o', BINARY_REL, main.pkg], cwdCtx);
}

async function prepareRust({ projectDir, buildCmd, ctx }) {
    if (!exists(projectDir, 'Cargo.toml')) {
        throw new Error('No Cargo.toml found in the project directory — set the root folder to your crate.');
    }
    await ensureCargo(ctx);
    const cwdCtx = { ...ctx, cwd: projectDir };
    await runArgv(['cargo', '--version'], cwdCtx);

    if (buildCmd) {
        ctx.pushLog(`🔨 Running build command (${buildCmd})...`);
        await runShell(buildCmd, cwdCtx);
        return;
    }

    const metaRaw = await runArgv(['cargo', 'metadata', '--no-deps', '--format-version', '1'], { ...cwdCtx, quiet: true });
    const { bin } = pickCargoBinary(JSON.parse(metaRaw), projectDir);
    ctx.pushLog(`🔨 Rust: building binary "${bin}" (release)...`);
    await runArgv(['cargo', 'build', '--release', '--bin', bin], cwdCtx);

    const targetDir = ctx.env.CARGO_TARGET_DIR || path.join(projectDir, 'target');
    const built = path.join(targetDir, 'release', bin);
    if (!fs.existsSync(built)) throw new Error(`cargo build succeeded but ${built} is missing.`);
    // Copy out of the shared target dir so this release keeps its own binary
    // (a later build overwrites target/, a rollback must not run that one).
    const dest = path.join(projectDir, BINARY_REL);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(built, dest);
    fs.chmodSync(dest, 0o755);
    ctx.pushLog(`📦 Binary copied to ${BINARY_REL}`);
}

/**
 * Install/build a runtime site inside its release. Throws on failure so the
 * deploy stops before `current` is switched.
 */
async function prepareRuntime({ framework, projectDir, sharedDir, buildCmd, startCmd, instances, pushLog }) {
    const runtime = runtimeOf(framework);
    if (!runtime) throw new Error(`${framework} is not a native runtime`);
    const ctx = { pushLog, env: buildEnv({ runtime, projectDir, sharedDir }) };
    if (sharedDir) fs.mkdirSync(path.join(sharedDir, '.cache'), { recursive: true });
    const build = typeof buildCmd === 'string' && buildCmd.trim() ? buildCmd.trim() : null;
    const start = typeof startCmd === 'string' && startCmd.trim() ? startCmd.trim() : null;

    if (runtime === 'python') {
        // The old FastAPI default build command installed into the system
        // Python (and fails outright under PEP 668). With the venv active it
        // is redundant with the install above, so don't run it twice.
        const redundant = build && /^pip3? install -r requirements\.txt$/.test(build);
        await preparePython({ framework, projectDir, startCmd: start, buildCmd: redundant ? null : build, workers: workerCount(instances), ctx });
    } else if (runtime === 'go') {
        await prepareGo({ projectDir, buildCmd: build, ctx });
    } else {
        await prepareRust({ projectDir, buildCmd: build, ctx });
    }
}

/**
 * The start command for a runtime site with none configured. Returns
 * { cmd, description } or throws when there is nothing to start.
 */
function defaultStartCommand({ framework, projectDir, instances }) {
    const runtime = runtimeOf(framework);
    if (runtime === 'python') {
        const start = detectPythonStart(projectDir, { framework, workers: workerCount(instances) });
        if (!start) {
            throw new Error('Could not work out how to start this Python app (no Django, ASGI/WSGI app or main.py found). Set a start command on the site\'s runtime page.');
        }
        return start;
    }
    if (runtime === 'go' || runtime === 'rust') {
        if (!exists(projectDir, BINARY_REL)) {
            throw new Error(`No ${BINARY_REL} binary in the release. If you use a custom build command, also set a start command that runs your binary.`);
        }
        return { cmd: `./${BINARY_REL}`, description: `compiled ${runtime === 'go' ? 'Go' : 'Rust'} binary` };
    }
    throw new Error(`${framework} is not a native runtime`);
}

/**
 * A start command a user saved before $PORT was supported often pins a port
 * (`--port 8000`, `-b 0.0.0.0:8000`). Returns that port when it differs from
 * the site's, so the deploy can say why Nginx answers 502.
 */
function pinnedPortMismatch(cmd, port) {
    if (!cmd) return null;
    const m = cmd.match(/(?:--port[ =]|-p\s+|--bind[ =]|-b\s+|:)(\d{2,5})\b/);
    if (!m) return null;
    return m[1] !== String(port) ? m[1] : null;
}

module.exports = {
    runtimeOf,
    BINARY_REL,
    toolchainDirs,
    buildPath,
    which,
    buildEnv,
    processEnv,
    workerCount,
    detectPythonInstall,
    detectPythonStart,
    hasPythonDep,
    detectGoMainPackage,
    pickCargoBinary,
    prepareRuntime,
    defaultStartCommand,
    pinnedPortMismatch,
    waitForPort,
};
