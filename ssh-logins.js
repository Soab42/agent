// Reports successful SSH logins to the control plane, when it asks for them.
//
// Logins are read from the systemd journal rather than `last`/wtmp, which only
// records interactive shells: scp, rsync, git and `ssh host command` never
// show up there.
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFile, spawn } = require('child_process');

// Fields starting with an underscore are set by journald itself, so a local
// user cannot plant a fake login with `logger -t sshd`. OpenSSH 9.8 moved
// sessions into a separate sshd-session program.
const MATCH = ['_UID=0', '_COMM=sshd', '_COMM=sshd-session'];
const ACK_TIMEOUT_MS = 15_000;
const RETRY_MS = 5_000;
const RESTART_MS = 30_000;
/** Failed logins move the journal on too; saving that now and then keeps a restart from re-reading days of them. */
const SAVE_EVERY_MS = 60_000;

const ACCEPTED = /^Accepted (\S+) for (.+) from (\S+) port (\d+)(?: ssh2)?(?:: (\S+) (SHA256:\S+|MD5:\S+))?/;

/** One `journalctl -o json` record as a login, or null when it is something else. */
function parseLogin(record) {
    // journald sends a message that is not plain text as an array of bytes.
    const message = Array.isArray(record.MESSAGE) ? Buffer.from(record.MESSAGE).toString('utf8') : record.MESSAGE;
    const found = typeof message === 'string' && message.match(ACCEPTED);
    if (!found) return null;
    const [, method, user, ip, port, keyType, fingerprint] = found;
    return {
        cursor: record.__CURSOR,
        at: new Date(Number(record.__REALTIME_TIMESTAMP) / 1000).toISOString(),
        method,
        user,
        ip,
        port: Number(port),
        keyType: keyType || null,
        fingerprint: fingerprint || null,
    };
}

/** Where to pick up: after the last reported entry, or from a time when that entry is unknown. */
function startArgs(state) {
    return state.cursor ? [`--after-cursor=${state.cursor}`] : [`--since=@${Math.floor(state.since / 1000)}`];
}

/** Rejects with what to do about it when the system journal cannot be read. */
function checkAccess(run = execFile) {
    return new Promise((resolve, reject) => {
        // systemd itself (PID 1) always logs to the system journal. Without
        // access journalctl can still exit 0 with the user's own entries only.
        run('journalctl', ['--system', '-q', '-n', '1', '-o', 'json', '_PID=1'], { timeout: 10_000 }, (err, stdout) => {
            if (String(stdout || '').trim()) return resolve();
            if (err && err.code === 'ENOENT') return reject(new Error('This server has no systemd journal, so logins cannot be followed.'));
            reject(new Error('The agent is not allowed to read the system journal. Reinstall the agent to give it access.'));
        });
    });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class LoginWatcher {
    constructor({ socket, statePath, spawnJournal = (args) => spawn('journalctl', args, { stdio: ['ignore', 'pipe', 'ignore'] }), retryMs = RETRY_MS, restartMs = RESTART_MS }) {
        Object.assign(this, { socket, statePath, spawnJournal, retryMs, restartMs });
        this.run = null;
    }

    /**
     * `watchId` names one period of being switched on. A different one than
     * last time means it was off in between, perhaps while the agent was
     * away, and logins from before are not reported.
     */
    start(watchId) {
        if (this.run && this.state.watchId === watchId) return;
        this.halt();
        const run = { child: null, stopped: false };
        this.run = run;
        // Remembered from the start, so logins are not lost if the agent stops before the first one.
        const saved = this.load();
        this.state = saved && saved.watchId === watchId ? saved : { watchId, since: Date.now() };
        this.save();
        this.follow(run).catch((err) => console.error(`SSH login watcher stopped: ${err.message}`));
    }

    stop() {
        this.halt();
        fs.rmSync(this.statePath, { force: true });
    }

    halt() {
        if (!this.run) return;
        this.run.stopped = true;
        if (this.run.child) this.run.child.kill();
        this.run = null;
    }

    async follow(run) {
        while (!run.stopped) {
            const usedCursor = !!this.state.cursor;
            const child = this.spawnJournal([
                '--system', '-q', '-f', '--no-tail', '-o', 'json', '--output-fields=MESSAGE', ...startArgs(this.state), ...MATCH,
            ]);
            run.child = child;
            child.on('error', (err) => console.error(`journalctl: ${err.message}`));
            let read = 0;
            // Waiting for each report before reading on makes journalctl wait too, so nothing piles up here.
            for await (const line of readline.createInterface({ input: child.stdout })) {
                if (run.stopped) return;
                read++;
                await this.handleLine(line, run);
            }
            if (run.stopped) return;
            // It only ends by itself when something is wrong. A cursor it cannot
            // find (the journal was cleared) would fail the same way for ever.
            if (usedCursor && read === 0) {
                delete this.state.cursor;
                this.save();
            }
            await delay(this.restartMs);
        }
    }

    async handleLine(line, run) {
        let record;
        try {
            record = JSON.parse(line);
        } catch {
            return;
        }
        if (!record.__CURSOR) return;
        const login = parseLogin(record);
        while (login && !(await this.report(login))) {
            if (run.stopped) return;
            await delay(this.retryMs);
        }
        if (run.stopped) return;
        this.state = { ...this.state, cursor: record.__CURSOR, since: Number(record.__REALTIME_TIMESTAMP) / 1000 };
        if (login || Date.now() - this.savedAt > SAVE_EVERY_MS) this.save();
    }

    /** True once the control plane has stored it. It drops repeats, so sending one twice is harmless. */
    report(login) {
        if (!this.socket.connected) return Promise.resolve(false);
        return new Promise((resolve) => {
            this.socket.timeout(ACK_TIMEOUT_MS).emit('ssh:login', login, (err, reply) => resolve(!err && !!reply && reply.ok === true));
        });
    }

    load() {
        try {
            const state = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
            return typeof state.since === 'number' ? state : null;
        } catch {
            return null;
        }
    }

    save() {
        this.savedAt = Date.now();
        try {
            fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
            fs.writeFileSync(this.statePath, JSON.stringify(this.state), { mode: 0o600 });
        } catch (err) {
            console.error(`Could not save the SSH login position: ${err.message}`);
        }
    }
}

let watcher = null;

/** SSH_LOGINS_WATCH { enabled, watchId }: sent when the setting changes and each time the agent connects. */
async function handleSshLogins(task, socket) {
    const reply = (result) => socket.emit('services:response', { task_id: task.task_id, action: task.action, ...result });
    watcher ??= new LoginWatcher({ socket, statePath: path.join(os.homedir(), '.proplay', 'ssh-logins.json') });
    if (!task.payload?.enabled) {
        watcher.stop();
        return reply({ data: { watching: false } });
    }
    try {
        await checkAccess();
    } catch (err) {
        return reply({ error: err.message, data: { watching: false } });
    }
    watcher.start(task.payload.watchId);
    reply({ data: { watching: true } });
}

module.exports = { handleSshLogins, LoginWatcher, parseLogin, startArgs, checkAccess };
