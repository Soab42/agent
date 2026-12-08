'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { prepareDeployScript, assertStillAt } = require('../deploy-script');
const { execDeploy } = require('../executor');

/**
 * Deploys the second of two commits with `script`, or rebuilds the first one, on a site whose live release is "old".
 * Every script here ends with `exit 3`: one that works would go on to the nginx
 * and PM2 of the machine that runs the tests.
 */
async function deploy(script, { rebuild = false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-script-'));
    const repo = path.join(root, 'repo'), site = path.join(root, 'site');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim();
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    for (const text of ['first', 'second']) {
        fs.writeFileSync(path.join(repo, 'index.html'), `${text} version`);
        git('add', '.');
        git('commit', '-qm', text);
    }

    const old = path.join(site, 'releases', 'old'), current = path.join(site, 'current');
    fs.mkdirSync(old, { recursive: true });
    fs.symlinkSync(old, current);

    const events = [];
    const socket = { emit: (name, data) => events.push([name, data]) };
    await execDeploy({
        deploy_id: 'd1', site_id: 's1',
        payload: { site_name: 'demo', release_id: 'new', base_path: site, repo_url: repo, branch: 'main', framework: 'NODEJS', source_type: 'GIT', deploy_script: `${script}\nexit 3`, env: {}, port: 3999, restore_commit: rebuild ? git('rev-parse', 'HEAD~1') : null },
    }, socket);
    const result = events.filter(([name]) => name === 'deploy:status').at(-1)[1];
    const out = { result, old, linkedTo: fs.readlinkSync(current), ranOn: fs.existsSync(path.join(site, 'releases', 'new', 'after')) };
    fs.rmSync(root, { recursive: true, force: true });
    return out;
}

test('a command that fails in the middle fails the deploy and leaves the live release', async () => {
    const { result, linkedTo, old, ranOn } = await deploy('git pull origin main\nfalse\ntouch after\necho "Application deployed!"');
    assert.strictEqual(result.status, 'FAILED');
    assert.match(result.failedStep, /^A command in the deploy script failed, so this release did not go live\. .*exit code 1/);
    assert.match(result.logs, /put "\|\| true" after it/);
    assert.doesNotMatch(result.logs, /Application deployed!/);
    assert.strictEqual(ranOn, false);
    assert.strictEqual(linkedTo, old);
});

test('a failure that the script allows does not stop it', async () => {
    const { result } = await deploy('false || true\nif false; then echo no; fi\necho "reached the end"');
    assert.match(result.logs, /reached the end/);
    assert.match(result.failedStep, /exit code 3/);
});

test('set +e brings the old behaviour back', async () => {
    const { result } = await deploy('set +e\nfalse\necho "reached the end"');
    assert.match(result.logs, /reached the end/);
});

test('a missing build script is allowed, other lines stay as they are', () => {
    assert.strictEqual(prepareDeployScript('pnpm install\npnpm run build\n  pnpm run build  \n'), 'pnpm install\npnpm run --if-present build\n  pnpm run --if-present build\n');
    for (const line of ['pnpm run build:css', 'pnpm run build && echo done', 'npm run build', '# pnpm run build', 'pnpm run --if-present build']) {
        assert.strictEqual(prepareDeployScript(line), line);
    }
});

test('Windows line ends are removed', () => {
    assert.strictEqual(prepareDeployScript('git pull\r\n\r\npnpm run build\r\n'), 'git pull\n\npnpm run --if-present build\n');
});

test('a deploy pulls, a rebuild stays at the commit of the old release', async () => {
    const script = 'git pull origin main\ngit log -1 --format=%s\ncat index.html';
    assert.match((await deploy(script)).result.logs, /second version/);
    const { logs } = (await deploy(script, { rebuild: true })).result;
    assert.match(logs, /Skipped git pull/);
    assert.match(logs, /first version/);
    assert.doesNotMatch(logs, /second version/);
});

test('a rebuild whose script moved to other code is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-commit-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    const first = git('rev-parse', 'HEAD');
    assert.doesNotThrow(() => assertStillAt(dir, first));
    git('commit', '-q', '--allow-empty', '-m', 'second');
    assert.throws(() => assertStillAt(dir, first), /did not go live/);
    fs.rmSync(dir, { recursive: true, force: true });
});
