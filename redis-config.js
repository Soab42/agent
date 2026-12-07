// Reads and replaces Redis' configuration through /usr/local/sbin/proplay-redis
// (see install.sh). The file can hold Redis' password, and tasks and replies
// are logged on both ends, so its text only travels encrypted.
const crypto = require('crypto');
const { encrypt, decrypt } = require('./crypto-utils');
const { runRootHelper, NEEDS_REINSTALL } = require('./root-helper');

const HELPER = '/usr/local/sbin/proplay-redis';
/** Up to 20 s each to prepare a changed way of storing data, to restart, and to go back if that fails. */
const SAVE_TIMEOUT_MS = 90_000;
const CODES = { 3: 'NOT_INSTALLED', 4: 'CHANGED', 5: 'REFUSED' };

const runHelper = (args, input, timeout) => runRootHelper(HELPER, args, input, timeout);

async function handleRedisConfig(task, socket, run = runHelper) {
    const reply = (result) => socket.emit('services:response', { task_id: task.task_id, action: task.action, ...result });
    try {
        let state = null;
        if (task.action === 'REDIS_CONFIG_SAVE') {
            state = (await run(['write', task.payload.sha256], decrypt(task.payload.contentEnc), SAVE_TIMEOUT_MS)).trim();
        }
        const content = await run(['read']);
        reply({ data: { contentEnc: encrypt(content), sha256: crypto.createHash('sha256').update(content).digest('hex'), state } });
    } catch (err) {
        const code = err.message === NEEDS_REINSTALL ? 'AGENT_REINSTALL' : CODES[err.exitCode] || 'FAILED';
        // Redis quotes the line it did not like, which can be the one with the password.
        reply({ error: 'The Redis configuration could not be read or changed.', data: { code, messageEnc: encrypt(err.message.slice(0, 2000)) } });
    }
}

module.exports = { handleRedisConfig };
