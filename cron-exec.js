'use strict';
const { exec } = require('child_process');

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

    exec(
        command,
        { cwd: cwd || undefined, timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 * 10 },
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
