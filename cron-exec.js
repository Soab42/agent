'use strict';
const { exec } = require('child_process');
const { buildPath } = require('./runtimes');

const MAX_OUTPUT_CHARS = 64 * 1024;
const TIMEOUT_MS = 10 * 60 * 1000;

function truncate(str) {
    if (!str) return str;
    return str.length > MAX_OUTPUT_CHARS ? str.slice(0, MAX_OUTPUT_CHARS) + '\n…[truncated]' : str;
}

/**
 * Runs a saved Command snippet on a cron schedule. Deliberately shell-aware
 * (unlike the AI agent's `EXEC` task, which only accepts a tight allowlist
 * of read-only diagnostic prefixes) — the command here was authored ahead
 * of time by a permissioned human via the Commands library and explicitly
 * attached to a cron job by someone with server:cron:manage, so the trust
 * boundary is "who can create/schedule this," not "what shell syntax is
 * this," the same way the interactive terminal already lets a user run any
 * saved Command without a syntax allowlist.
 */
function handleCronExec(task, socket) {
    const { task_id, payload = {} } = task;
    const respond = (data, error = null) => {
        socket.emit('cron:response', { task_id, data, error });
    };

    const { command, cwd } = payload;
    if (!command) return respond(null, 'command is required');

    // Extra variables the control plane sets for this site (e.g. a Docker
    // site's COMPOSE_PROJECT_NAME). Plain NAME=string pairs only; PATH and
    // loader variables are never taken from the payload.
    const extraEnv = {};
    for (const [key, value] of Object.entries(payload.env || {})) {
        if (/^[A-Z_][A-Z0-9_]*$/.test(key) && typeof value === 'string'
            && !['PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'NODE_OPTIONS'].includes(key)) {
            extraEnv[key] = value;
        }
    }

    exec(
        command,
        {
            cwd: cwd || undefined,
            timeout: TIMEOUT_MS,
            maxBuffer: 1024 * 1024 * 10,
            // Toolchains the agent installed for Go/Rust sites live in its
            // home dir, which the daemon's own PATH usually lacks.
            env: { ...process.env, ...extraEnv, PATH: buildPath([], process.env.PATH) },
        },
        (err, stdout, stderr) => {
            if (err && err.killed) {
                return respond(null, `Command timed out after ${TIMEOUT_MS / 1000}s`);
            }
            respond({
                exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
                stdout: truncate(stdout),
                stderr: truncate(stderr),
            });
        },
    );
}

module.exports = { handleCronExec };
