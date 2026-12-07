'use strict';

const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

// Same allowed-roots policy as site-manager.js / filemanager.js: a worker may
// only be started inside a directory the agent deploys sites under.
const ALLOWED_ROOTS = (process.env.FS_ALLOWED_ROOTS || '/var/www,/home,/root/proplay')
    .split(',')
    .map((p) => path.resolve(p.trim()))
    .filter(Boolean);

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_,.-]*$/;
const ID_RE = /^[A-Za-z0-9_-]+$/;
const MAX_PROCESSES = 20;

const prefixFor = (workerId) => `proplay-queue-${workerId}-`;

function runPm2(args, opts) {
    return execFileAsync('pm2', args, { maxBuffer: 10 * 1024 * 1024, ...opts });
}

/**
 * The process array from `pm2 jlist` output. pm2 can print banner lines first,
 * and they start with "[" too ("[PM2] Spawning PM2 daemon..."), so look for the
 * line where the JSON array itself begins.
 */
function parseJlist(stdout) {
    const m = /^\[\s*(?:\{|\])/m.exec(stdout);
    return m ? JSON.parse(stdout.slice(m.index)) : [];
}

/** This worker's PM2 processes, from `pm2 jlist` (name prefix is the only link to the DB row). */
async function listProcesses(workerId) {
    const { stdout } = await runPm2(['jlist']);
    const all = parseJlist(stdout);
    const prefix = prefixFor(workerId);
    return all
        .filter((p) => typeof p.name === 'string' && p.name.startsWith(prefix))
        .map((p) => ({
            name: p.name,
            status: p.pm2_env && p.pm2_env.status,
            pid: p.pid || null,
            restarts: (p.pm2_env && p.pm2_env.restart_time) || 0,
            uptimeMs: p.pm2_env && p.pm2_env.pm_uptime ? Date.now() - p.pm2_env.pm_uptime : null,
            memory: (p.monit && p.monit.memory) || 0,
            cpu: (p.monit && p.monit.cpu) || 0,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function intIn(value, name, min, max) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
    return n;
}

/**
 * Builds the `php artisan queue:work` argv. Every value is re-validated here
 * (the backend validates too) because these end up as process arguments on
 * the server; there is never a shell involved.
 */
function buildArgs(p) {
    if (!ID_RE.test(String(p.worker_id || ''))) throw new Error('invalid worker_id');
    if (!NAME_RE.test(String(p.connection || ''))) throw new Error('invalid connection name');
    if (!NAME_RE.test(String(p.queue || ''))) throw new Error('invalid queue name');
    const cwd = path.resolve(String(p.cwd || ''));
    if (!ALLOWED_ROOTS.some((root) => cwd.startsWith(root + path.sep))) {
        throw new Error('cwd is outside the allowed site roots');
    }
    const processes = intIn(p.processes, 'processes', 1, MAX_PROCESSES);
    const work = [
        'queue:work', p.connection,
        `--queue=${p.queue}`,
        `--sleep=${intIn(p.sleep, 'sleep', 0, 3600)}`,
        `--tries=${intIn(p.tries, 'tries', 0, 1000)}`,
        `--timeout=${intIn(p.timeout, 'timeout', 0, 86400)}`,
        `--memory=${intIn(p.memory, 'memory', 32, 16384)}`,
        `--backoff=${intIn(p.backoff, 'backoff', 0, 86400)}`,
    ];
    if (p.max_jobs != null) work.push(`--max-jobs=${intIn(p.max_jobs, 'max_jobs', 1, 1000000)}`);
    if (p.max_time != null) work.push(`--max-time=${intIn(p.max_time, 'max_time', 1, 31536000)}`);
    if (p.force) work.push('--force');
    return { cwd, processes, work };
}

async function deleteAll(workerId) {
    for (const proc of await listProcesses(workerId)) {
        try {
            await runPm2(['delete', proc.name]);
        } catch (e) {
            // already gone
        }
    }
}

/**
 * PM2 cluster mode is Node-only, so "N processes" is N fork-mode entries
 * (`--interpreter php` runs `php artisan …`), each named
 * proplay-queue-<workerId>-<n>. Any previous entries are removed first so
 * START is also how a changed configuration is applied.
 */
async function startWorker(p) {
    const { cwd, processes, work } = buildArgs(p);
    await deleteAll(p.worker_id);
    for (let n = 1; n <= processes; n++) {
        await runPm2(
            [
                'start', path.join(cwd, 'artisan'),
                '--name', `${prefixFor(p.worker_id)}${n}`,
                '--interpreter', 'php',
                '--cwd', cwd,
                '--', ...work,
            ],
            { cwd },
        );
    }
    await runPm2(['save']);
}

async function stopWorker(p) {
    if (!ID_RE.test(String(p.worker_id || ''))) throw new Error('invalid worker_id');
    for (const proc of await listProcesses(p.worker_id)) {
        await runPm2(['stop', proc.name]);
    }
    await runPm2(['save']);
}

/**
 * Restart in place when the full set is present (PM2 keeps the stored `cwd`,
 * which is the `current` symlink, so a restart lands in the newest release);
 * otherwise start from scratch.
 */
async function restartWorker(p) {
    const { processes } = buildArgs(p);
    const existing = await listProcesses(p.worker_id);
    if (existing.length !== processes) return startWorker(p);
    for (const proc of existing) {
        await runPm2(['restart', proc.name]);
    }
    await runPm2(['save']);
}

async function deleteWorker(p) {
    if (!ID_RE.test(String(p.worker_id || ''))) throw new Error('invalid worker_id');
    await deleteAll(p.worker_id);
    await runPm2(['save']);
}

async function handleQueueWorker(task, socket) {
    const { task_id, action, payload = {} } = task;
    const respond = (data, error = null) => socket.emit('cron:response', { task_id, data, error });

    try {
        switch (action) {
            case 'QUEUE_WORKER_START':
                await startWorker(payload);
                break;
            case 'QUEUE_WORKER_STOP':
                await stopWorker(payload);
                break;
            case 'QUEUE_WORKER_RESTART':
                await restartWorker(payload);
                break;
            case 'QUEUE_WORKER_DELETE':
                await deleteWorker(payload);
                break;
            case 'QUEUE_WORKER_STATUS':
                if (!ID_RE.test(String(payload.worker_id || ''))) throw new Error('invalid worker_id');
                return respond({ processes: await listProcesses(payload.worker_id) });
            default:
                return respond(null, `Unknown queue worker action: ${action}`);
        }
        respond({ processes: await listProcesses(payload.worker_id) });
    } catch (err) {
        respond(null, (err && (err.stderr || err.message) || 'Queue worker task failed').toString().slice(0, 2000));
    }
}

module.exports = { handleQueueWorker, parseJlist };
