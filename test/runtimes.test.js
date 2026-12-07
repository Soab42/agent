'use strict';

// Run with: cd agent && npm test   (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const rt = require('../runtimes');
const dm = require('../docker-manager');
const { shellWrap } = require('../pm2-manager');

const created = [];
test.after(() => {
    for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

/** Make a throwaway project dir from { 'rel/path': 'content' }. */
function project(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-rt-'));
    created.push(dir);
    for (const [rel, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
    }
    return dir;
}

test('runtimeOf maps the native frameworks only', () => {
    assert.equal(rt.runtimeOf('FASTAPI'), 'python');
    assert.equal(rt.runtimeOf('PYTHON'), 'python');
    assert.equal(rt.runtimeOf('GO'), 'go');
    assert.equal(rt.runtimeOf('RUST'), 'rust');
    for (const fw of ['NEXTJS', 'NODEJS', 'DOCKER', 'LARAVEL', 'STATIC', null, undefined]) {
        assert.equal(rt.runtimeOf(fw), null);
    }
});

test('buildPath puts the venv first and keeps toolchain dirs, without duplicates', () => {
    const p = rt.buildPath(['/x/.venv/bin'], '/usr/bin:/bin:/usr/bin', '/home/u').split(':');
    assert.equal(p[0], '/x/.venv/bin');
    assert.ok(p.includes('/home/u/.cargo/bin'));
    assert.ok(p.includes('/usr/local/go/bin'));
    assert.equal(p.filter((d) => d === '/usr/bin').length, 1);
});

test('Python install plan follows the lockfile, falling back when the tool is missing', () => {
    assert.equal(rt.detectPythonInstall(project({ 'uv.lock': '', 'pyproject.toml': '' }), { uv: true }).kind, 'uv');
    assert.equal(rt.detectPythonInstall(project({ 'uv.lock': '', 'pyproject.toml': '' }), { uv: false }).kind, 'pyproject');
    assert.equal(rt.detectPythonInstall(project({ 'poetry.lock': '', 'pyproject.toml': '' }), { poetry: true }).kind, 'poetry');
    assert.equal(rt.detectPythonInstall(project({ 'requirements.txt': 'flask' })).kind, 'requirements');
    assert.equal(rt.detectPythonInstall(project({ Pipfile: '' })).kind, 'pipenv');
    assert.equal(rt.detectPythonInstall(project({ 'main.py': '' })).kind, 'none');
});

test('hasPythonDep matches real dependency names only', () => {
    assert.ok(rt.hasPythonDep('fastapi==0.110\nuvicorn', 'fastapi'));
    assert.ok(rt.hasPythonDep('dependencies = ["fastapi[all]>=0.1"]', 'fastapi'));
    assert.ok(rt.hasPythonDep('flask = "^3.0"', 'flask'));
    assert.ok(!rt.hasPythonDep('fastapi-users==1', 'fastapi'));
    assert.ok(!rt.hasPythonDep('flask-cors', 'flask'));
});

test('FastAPI start binds $PORT on localhost and finds the app object', () => {
    const dir = project({
        'requirements.txt': 'fastapi\n',
        'app/main.py': 'from fastapi import FastAPI\napi = FastAPI(title="x")\n',
    });
    const start = rt.detectPythonStart(dir, { framework: 'PYTHON', workers: 3 });
    assert.equal(start.serverPackage, 'uvicorn');
    assert.match(start.cmd, /^\.venv\/bin\/uvicorn app\.main:api /);
    assert.match(start.cmd, /--host 127\.0\.0\.1 --port \$PORT/);
    assert.match(start.cmd, /--workers 3/);
});

test('FASTAPI framework without a recognisable file still defaults to main:app', () => {
    const start = rt.detectPythonStart(project({ 'requirements.txt': 'fastapi' }), { framework: 'FASTAPI' });
    assert.match(start.cmd, /uvicorn main:app /);
});

test('Django start uses gunicorn on the settings package wsgi', () => {
    const dir = project({
        'manage.py': '',
        'requirements.txt': 'Django>=5\n',
        'mysite/wsgi.py': 'application = get_wsgi_application()',
        'mysite/settings.py': '',
    });
    const start = rt.detectPythonStart(dir, { framework: 'PYTHON' });
    assert.equal(start.serverPackage, 'gunicorn');
    assert.match(start.cmd, /gunicorn mysite\.wsgi:application --bind 127\.0\.0\.1:\$PORT/);
});

test('Flask start uses gunicorn on the Flask object', () => {
    const dir = project({ 'requirements.txt': 'flask', 'app.py': 'from flask import Flask\nserver = Flask(__name__)\n' });
    const start = rt.detectPythonStart(dir, { framework: 'PYTHON' });
    assert.match(start.cmd, /gunicorn app:server --bind 127\.0\.0\.1:\$PORT/);
});

test('A plain script falls back to python, nothing at all returns null', () => {
    assert.match(rt.detectPythonStart(project({ 'main.py': 'print(1)' }), {}).cmd, /^\.venv\/bin\/python main\.py$/);
    assert.equal(rt.detectPythonStart(project({ 'README.md': '' }), {}), null);
});

test('Go main package: root first, then cmd/<module name>', () => {
    assert.equal(rt.detectGoMainPackage(project({ 'go.mod': 'module x', 'main.go': 'package main' })).pkg, '.');
    const multi = project({
        'go.mod': 'module github.com/acme/billing\n',
        'cmd/worker/main.go': 'package main',
        'cmd/billing/main.go': 'package main',
        'internal/x/x.go': 'package x',
    });
    const pick = rt.detectGoMainPackage(multi);
    assert.equal(pick.pkg, './cmd/billing');
    assert.match(pick.note, /also found: \.\/cmd\/worker/);
    const nested = project({ 'go.mod': 'module m', 'server/main.go': '// x\npackage main\n', 'lib/lib.go': 'package lib' });
    assert.equal(rt.detectGoMainPackage(nested).pkg, './server');
    assert.equal(rt.detectGoMainPackage(project({ 'go.mod': 'module m', 'lib.go': 'package lib' })), null);
    // _test.go files never make a package main
    assert.equal(rt.detectGoMainPackage(project({ 'go.mod': 'module m', 'x_test.go': 'package main' })), null);
});

test('Cargo binary selection', () => {
    const dir = '/srv/app';
    const pkg = (name, bins, extra = {}) => ({
        name,
        manifest_path: `${dir}/Cargo.toml`,
        targets: bins.map((b) => ({ name: b, kind: ['bin'] })).concat([{ name, kind: ['lib'] }]),
        ...extra,
    });
    assert.deepEqual(rt.pickCargoBinary({ packages: [pkg('api', ['api', 'migrate'])] }, dir), { bin: 'api', pkg: 'api' });
    assert.deepEqual(rt.pickCargoBinary({ packages: [pkg('svc', ['a', 'b'], { default_run: 'b' })] }, dir), { bin: 'b', pkg: 'svc' });
    assert.deepEqual(rt.pickCargoBinary({ packages: [pkg('svc', ['server'])] }, dir), { bin: 'server', pkg: 'svc' });
    // workspace root without a package: the only bin among members
    const member = { name: 'web', manifest_path: `${dir}/crates/web/Cargo.toml`, targets: [{ name: 'web', kind: ['bin'] }] };
    assert.deepEqual(rt.pickCargoBinary({ packages: [member] }, dir), { bin: 'web', pkg: 'web' });
    assert.throws(() => rt.pickCargoBinary({ packages: [pkg('svc', ['a', 'b'])] }, dir), /Several binaries/);
    assert.throws(() => rt.pickCargoBinary({ packages: [pkg('svc', [])] }, dir), /No binary target/);
});

test('Go/Rust default start runs the built binary, and complains when it is missing', () => {
    const dir = project({ '.proplay/app': 'bin' });
    assert.equal(rt.defaultStartCommand({ framework: 'GO', projectDir: dir }).cmd, './.proplay/app');
    assert.throws(() => rt.defaultStartCommand({ framework: 'RUST', projectDir: project({}) }), /No \.proplay\/app binary/);
});

test('pinnedPortMismatch flags hard-coded ports that are not the site port', () => {
    assert.equal(rt.pinnedPortMismatch('uvicorn main:app --host 0.0.0.0 --port 8000', 3005), '8000');
    assert.equal(rt.pinnedPortMismatch('gunicorn app:app -b 0.0.0.0:8000', 3005), '8000');
    assert.equal(rt.pinnedPortMismatch('uvicorn main:app --port 3005', 3005), null);
    assert.equal(rt.pinnedPortMismatch('uvicorn main:app --port $PORT', 3005), null);
    assert.equal(rt.pinnedPortMismatch('./.proplay/app', 3005), null);
});

test('processEnv loads .env, but the site port always wins', () => {
    const dir = project({ '.env': 'DATABASE_URL=postgres://x\nPORT=9999\nPATH=/evil\n' });
    const logs = [];
    const env = rt.processEnv({ runtime: 'go', projectDir: dir, port: 3010, pushLog: (m) => logs.push(m) });
    assert.equal(env.DATABASE_URL, 'postgres://x');
    assert.equal(env.PORT, '3010');
    assert.notEqual(env.PATH, '/evil');
    assert.ok(logs.some((l) => /PORT=9999/.test(l)));
});

test('workerCount', () => {
    assert.equal(rt.workerCount('1'), 1);
    assert.equal(rt.workerCount('4'), 4);
    assert.equal(rt.workerCount('max'), Math.max(1, os.cpus().length));
    assert.equal(rt.workerCount('nope'), 1);
});

test('shellWrap execs plain commands only', () => {
    assert.equal(shellWrap('./.proplay/app'), 'exec ./.proplay/app');
    assert.equal(shellWrap('exec ./x'), 'exec ./x');
    assert.equal(shellWrap('cd api && ./server'), 'cd api && ./server');
});

// --- Docker -----------------------------------------------------------------

test('dockerfileExposedPorts reads the last EXPOSE, skipping udp and variables', () => {
    assert.deepEqual(dm.dockerfileExposedPorts('FROM a\nEXPOSE 3000\nFROM b\nEXPOSE 8000/tcp 53/udp $X\n'), [8000]);
    assert.deepEqual(dm.dockerfileExposedPorts('FROM a\n'), []);
});

test('pickContainerPort: .env PORT, then the site port, then the exposed port', () => {
    assert.equal(dm.pickContainerPort({ envPort: '5000', exposed: [80], hostPort: 3001 }).port, 5000);
    assert.equal(dm.pickContainerPort({ exposed: [], hostPort: 3001 }).port, 3001);
    assert.equal(dm.pickContainerPort({ exposed: [80, 3001], hostPort: 3001 }).port, 3001);
    assert.equal(dm.pickContainerPort({ exposed: [8000], hostPort: 3001 }).port, 8000);
});

test('planComposePublish keeps a file that already publishes the port', () => {
    const cfg = { services: { n8n: { ports: [{ target: 5678, published: '3001' }] } } };
    assert.deepEqual(dm.planComposePublish(cfg, 3001), { action: 'none', service: 'n8n' });
});

test('planComposePublish picks the web-facing service and its container port', () => {
    const cfg = {
        services: {
            db: { image: 'postgres', ports: [{ target: 5432, published: '5432' }] },
            web: { build: { context: '/x' }, ports: [{ target: 8000, published: '80' }] },
            worker: { build: { context: '/x' } },
        },
    };
    const plan = dm.planComposePublish(cfg, 3002);
    assert.equal(plan.action, 'override');
    assert.equal(plan.service, 'web');
    assert.equal(plan.containerPort, 8000);
    assert.equal(plan.replacesPorts, true);

    const exposeOnly = dm.planComposePublish({ services: { api: { expose: ['9000'] }, redis: { image: 'redis' } } }, 3002);
    assert.equal(exposeOnly.service, 'api');
    assert.equal(exposeOnly.containerPort, 9000);

    const buildOnly = dm.planComposePublish({ services: { redis: { image: 'redis' }, app: { build: { context: '/x' } } } }, 3002);
    assert.equal(buildOnly.service, 'app');
    assert.equal(buildOnly.containerPort, null);

    assert.equal(dm.planComposePublish({ services: {} }, 1).action, 'unknown');
});

test('composeOverrideYaml publishes on localhost, with !override when supported', () => {
    const y = dm.composeOverrideYaml({ service: 'web', hostPort: 3002, containerPort: 8000, supportsOverrideTag: true });
    assert.match(y, /"web":\n {4}ports: !override\n {6}- "127\.0\.0\.1:3002:8000"/);
    assert.doesNotMatch(dm.composeOverrideYaml({ service: 'web', hostPort: 1, containerPort: 2, supportsOverrideTag: false }), /!override/);
});

test('composeSupportsOverrideTag', () => {
    assert.equal(dm.composeSupportsOverrideTag('2.24.4'), true);
    assert.equal(dm.composeSupportsOverrideTag('v2.29.1-desktop.1'), true);
    assert.equal(dm.composeSupportsOverrideTag('2.24.3'), false);
    assert.equal(dm.composeSupportsOverrideTag('2.20.0'), false);
    assert.equal(dm.composeSupportsOverrideTag(''), false);
});

test('composeServicesWithoutRestart leaves out own settings and jobs others wait for', () => {
    const cfg = {
        services: {
            web: { depends_on: { migrate: { condition: 'service_completed_successfully' }, db: { condition: 'service_started' } } },
            db: {},
            migrate: {},
            never: { restart: 'no' },
            always: { restart: 'always' },
            swarm: { deploy: { restart_policy: { condition: 'on-failure' } } },
            limits: { deploy: { resources: {} } },
        },
    };
    assert.deepEqual(dm.composeServicesWithoutRestart(cfg), ['web', 'db', 'limits']);
    assert.deepEqual(dm.composeServicesWithoutRestart(null), []);
});

/**
 * Deploy a compose project against a stand-in `docker` that answers `config`
 * and `ps` from the arguments and records every call. Runs in a child process
 * because the settle delay is read when the module loads.
 */
function composeDeploy({ config, ps, updateFails = false }) {
    const dir = project({
        'app/compose.yml': 'services: {}',
        'config.json': JSON.stringify(config),
        'ps.txt': ps.map((row) => row.join('\t')).join('\n') + '\n',
        'bin/docker': `#!/bin/sh
echo "$*" >> "$FAKE/calls.txt"
case " $* " in
  *" update "*) ${updateFails ? 'echo refused >&2; exit 1' : 'exit 0'} ;;
  *" config "*) cat "$FAKE/config.json" ;;
  *" ps "*) cat "$FAKE/ps.txt" ;;
  *" version "*) echo 2.40.3 ;;
esac
`,
        'run.js': `
const dm = require(${JSON.stringify(require.resolve('../docker-manager'))});
const log = [];
dm.startOrRestartContainer(
    { site_id: 'abc', site_name: 'shop.test', port: 3002, project_dir: process.env.FAKE + '/app' },
    (line) => log.push(line),
).then(() => null, (e) => e.message).then((error) => console.log(JSON.stringify({ error, log })));
`,
    });
    fs.chmodSync(path.join(dir, 'bin/docker'), 0o755);
    const out = execFileSync(process.execPath, [path.join(dir, 'run.js')], {
        encoding: 'utf8',
        env: { ...process.env, FAKE: dir, PATH: `${dir}/bin:${process.env.PATH}`, PROPLAY_DOCKER_SETTLE_MS: '1' },
    });
    const calls = fs.readFileSync(path.join(dir, 'calls.txt'), 'utf8').split('\n');
    return { ...JSON.parse(out), updates: calls.filter((c) => c.startsWith('update ')) };
}

const published = { ports: [{ target: 80, published: '3002' }] };

test('a compose deploy sets a restart policy on what is still running', () => {
    const r = composeDeploy({
        config: { services: { web: published, worker: {}, seed: {}, cron: { restart: 'no' } } },
        ps: [
            ['web', 'running', 'Up 5 seconds', 'id-web'],
            ['worker', 'running', 'Up 5 seconds', 'id-w1'],
            ['worker', 'running', 'Up 5 seconds', 'id-w2'],
            ['seed', 'exited', 'Exited (0) 3 seconds ago', 'id-seed'],
            ['cron', 'running', 'Up 5 seconds', 'id-cron'],
        ],
    });
    assert.equal(r.error, null);
    assert.deepEqual(r.updates, ['update --restart unless-stopped id-web id-w1 id-w2']);
});

test('a compose deploy that fails its check sets no restart policy', () => {
    const r = composeDeploy({
        config: { services: { web: published, db: {} } },
        ps: [['db', 'running', 'Up 5 seconds', 'id-db'], ['web', 'exited', 'Exited (1) 3 seconds ago', 'id-web']],
    });
    assert.ok(r.error);
    assert.deepEqual(r.updates, []);
});

test('a compose deploy succeeds with a warning when the policy cannot be set', () => {
    const r = composeDeploy({
        config: { services: { web: published } },
        ps: [['web', 'running', 'Up 5 seconds', 'id-web']],
        updateFails: true,
    });
    assert.equal(r.error, null);
    assert.ok(r.log.some((l) => l.includes('Could not set a restart policy on "web"')));
});

test('findComposeFile accepts compose.yaml as an explicit file', () => {
    const dir = project({ 'compose.yaml': 'services: {}', Dockerfile: 'FROM x' });
    assert.equal(dm.findComposeFile(dir, ''), 'compose.yaml');
    assert.equal(dm.findComposeFile(dir, 'compose.yaml'), 'compose.yaml');
    assert.equal(dm.findComposeFile(dir, 'Dockerfile'), null);
});
