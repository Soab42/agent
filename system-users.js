// System users and their SSH keys. Everything that needs root goes through
// /usr/local/sbin/proplay-users, which install.sh puts there (see the comment
// in install.sh for what it refuses).
const crypto = require('crypto');
const fs = require('fs');
const { runRootHelper, NEEDS_REINSTALL } = require('./root-helper');

const HELPER = '/usr/local/sbin/proplay-users';

const KEY = /(?:^|\s)((?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)(?:-cert-v01@openssh\.com)?)\s+([A-Za-z0-9+/]+=*)(?:\s+(.*))?$/;

/** The keys in an authorized_keys file. `line` is the whole line, which is what removing one needs. */
function parseKeys(text) {
    return text.split('\n').flatMap((raw) => {
        const line = raw.replace(/\r$/, '');
        if (!line.trim() || line.trim().startsWith('#')) return [];
        const found = line.match(KEY);
        if (!found) return [];
        const [, type, blob, comment] = found;
        const hash = crypto.createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '');
        return [{ line: raw, type, fingerprint: `SHA256:${hash}`, comment: (comment || '').trim(), restricted: !line.trimStart().startsWith(type) }];
    });
}

function parseList(output) {
    return output.split('\n').filter(Boolean).map((row) => {
        const [name, uid, kind, keys] = row.split('\t');
        return { name, uid: Number(uid), kind, keys: parseKeys(Buffer.from(keys || '', 'base64').toString('utf8')) };
    });
}

/** Accounts someone could log in to that Proplay does not manage, from /etc/passwd. */
function otherLogins(passwd, known) {
    return passwd.split('\n').flatMap((row) => {
        const [name, , uid, , , , shell] = row.split(':');
        const login = shell && !/(?:nologin|false|sync)$/.test(shell) && (uid === '0' || (Number(uid) >= 1000 && Number(uid) < 60000));
        return login && !known.includes(name) ? [name] : [];
    });
}

const runHelper = (args, input) => runRootHelper(HELPER, args, input);

async function list(run = runHelper, passwd = () => fs.readFileSync('/etc/passwd', 'utf8')) {
    const users = parseList(await run(['list']));
    return {
        users: users.map((u) => ({ ...u, keys: u.keys.map(({ line, ...key }) => key) })),
        others: otherLogins(passwd(), users.map((u) => u.name)),
    };
}

const ACTIONS = {
    SYSTEM_USERS_LIST: () => {},
    SYSTEM_USER_CREATE: ({ name }, run) => run(['create', name]),
    SYSTEM_USER_DELETE: ({ name }, run) => run(['delete', name]),
    SYSTEM_USER_KEY_ADD: async ({ name, publicKey, fingerprint }, run) => {
        const user = parseList(await run(['list'])).find((u) => u.name === name);
        if (user?.keys.some((k) => k.fingerprint === fingerprint)) throw new Error(`"${name}" already has this key.`);
        await run(['key-add', name], `${publicKey}\n`);
    },
    SYSTEM_USER_KEY_REMOVE: async ({ name, fingerprint }, run) => {
        const user = parseList(await run(['list'])).find((u) => u.name === name);
        // The same key can be listed more than once, with different options.
        const lines = [...new Set((user?.keys ?? []).filter((k) => k.fingerprint === fingerprint).map((k) => k.line))];
        for (const line of lines) await run(['key-remove', name], `${line}\n`);
    },
};

/** Every action answers with the users as they are afterwards. */
async function handleSystemUsers(task, socket, run = runHelper) {
    const reply = (result) => socket.emit('services:response', { task_id: task.task_id, action: task.action, ...result });
    try {
        await ACTIONS[task.action](task.payload ?? {}, run);
        reply({ data: await list(run) });
    } catch (err) {
        // Anything before the last line is from the tools the helper uses.
        reply({ error: err.message.split('\n').pop(), data: { needsReinstall: err.message === NEEDS_REINSTALL } });
    }
}

module.exports = { handleSystemUsers, parseKeys, parseList, otherLogins, HELPER };
