'use strict';

// Run with: cd agent && npm test   (node --test, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rollback } = require('../rollback');

/** A site with two releases, `current` on rel-2, and a stub `pm2` that records its calls. */
function setup(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proplay-rb-')));
    const oldPath = process.env.PATH;
    t.after(() => {
        process.env.PATH = oldPath;
        fs.rmSync(root, { recursive: true, force: true });
    });
    for (const rel of ['rel-1', 'rel-2']) fs.mkdirSync(path.join(root, 'releases', rel), { recursive: true });
    fs.symlinkSync(path.join(root, 'releases', 'rel-2'), path.join(root, 'current'));
    const bin = path.join(root, 'bin');
    const calls = path.join(root, 'calls.txt');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'pm2'), `#!/bin/sh\necho "$(pwd -P)|$*" >> "${calls}"\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${oldPath}`;

    const events = [];
    const run = (extra) => rollback({
        site_id: 'site1',
        payload: { site_name: 'app.test', base_path: root, release_id: 'rel-1', port: 3001, root_folder: null, ...extra },
    }, { emit: (ev, data) => events.push({ ev, data }) });
    const pm2Calls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);
    return { root, run, events, pm2Calls };
}

test('rollback re-creates the PM2 process from the rolled-back release', async (t) => {
    for (const framework of ['NODEJS', 'PYTHON']) {
        await t.test(framework, async (t2) => {
            const { root, run, events, pm2Calls } = setup(t2);
            await run({ framework, start_cmd: 'node server.js', start_args: null, pm2_instances: '1' });

            assert.equal(events.at(-1).data.status, 'SUCCESS');
            assert.equal(fs.realpathSync(path.join(root, 'current')), path.join(root, 'releases', 'rel-1'));
            const calls = pm2Calls();
            assert.ok(!calls.some((c) => c.includes('|restart')), 'pm2 restart keeps the old release directory');
            const start = calls.find((c) => c.includes('|start'));
            assert.ok(start.startsWith(path.join(root, 'releases', 'rel-1') + '|'), start);
            assert.match(start, /node server\.js --name app\.test-3001/);
        });
    }
});

test('rollback starts an MCP server from its configured entry point', async (t) => {
    const { run, events, pm2Calls } = setup(t);
    await run({ framework: 'MCP_SERVER', start_cmd: null, start_args: null, pm2_instances: '1', mcp_runtime: 'python', mcp_entry: 'src/app.py:mcp' });
    assert.equal(events.at(-1).data.status, 'SUCCESS');
    assert.match(pm2Calls().find((c) => c.includes('|start')), /fastmcp run src\/app\.py:mcp .*--host 127\.0\.0\.1 --port 3001/);
});

test('rollback without start settings fails instead of claiming success', async (t) => {
    const { run, events, pm2Calls } = setup(t);
    await run({ framework: 'NODEJS' });
    assert.equal(events.at(-1).data.status, 'FAILED');
    assert.deepEqual(pm2Calls(), []);
});

test('nginx-served sites roll back with the symlink alone', async (t) => {
    const { run, events, pm2Calls } = setup(t);
    await run({ framework: 'STATIC' });
    assert.equal(events.at(-1).data.status, 'SUCCESS');
    assert.equal(events.at(-1).data.releaseId, 'rel-1', 'the control plane records this as the live release');
    assert.deepEqual(pm2Calls(), []);
});
