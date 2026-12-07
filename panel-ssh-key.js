// Lets the panel log in over SSH as the user this agent runs as. Needs no root,
// so an agent that was only updated, not reinstalled, can do it too.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseKeys } = require('./system-users');

const PANEL_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+=*( [\w.@-]+)?$/;

/** Returns whether the key had to be added. */
function authorize(publicKey, home) {
    if (typeof publicKey !== 'string' || !PANEL_KEY.test(publicKey)) throw new Error('That is not the key of a Proplay panel.');
    const [{ fingerprint }] = parseKeys(publicKey);
    const dir = path.join(home, '.ssh');
    const file = path.join(dir, 'authorized_keys');
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    // One with options in front of it may not be good for a normal login.
    if (parseKeys(current).some((key) => key.fingerprint === fingerprint && !key.restricted)) return false;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A file that does not end in a newline would swallow the new key.
    fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${publicKey}\n`, { mode: 0o600 });
    return true;
}

function handlePanelSshKey(task, socket, { username, homedir } = os.userInfo()) {
    const reply = (result) => socket.emit('services:response', { task_id: task.task_id, action: task.action, ...result });
    try {
        reply({ data: { username, added: authorize(task.payload?.publicKey, homedir) } });
    } catch (err) {
        reply({ error: `The agent could not add the key for "${username}": ${err.message}` });
    }
}

module.exports = { handlePanelSshKey };
