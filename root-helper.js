// Runs one of the root-owned scripts that install.sh puts in /usr/local/sbin.
const fs = require('fs');
const { spawn } = require('child_process');

const NEEDS_REINSTALL = 'The agent on this server was installed before it could do this. Reinstall the agent to add it.';

/** Resolves with what it printed. Rejects with its message and, as `exitCode`, its exit status. */
function runRootHelper(helper, args, input = '', timeout = 20_000) {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(helper)) return reject(new Error(NEEDS_REINSTALL));
        const child = spawn('sudo', ['-n', helper, ...args], { stdio: ['pipe', 'pipe', 'pipe'], timeout });
        const stdout = [];
        let stderr = '';
        child.stdout.on('data', (d) => stdout.push(d));
        child.stderr.on('data', (d) => (stderr += d));
        child.stdin.on('error', () => {}); // It may refuse before reading.
        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) return resolve(Buffer.concat(stdout).toString('utf8'));
            const message = /^sudo:/m.test(stderr) ? NEEDS_REINSTALL : stderr.trim() || 'The server did not finish this in time.';
            reject(Object.assign(new Error(message), { exitCode: code }));
        });
        child.stdin.end(input);
    });
}

module.exports = { runRootHelper, NEEDS_REINSTALL };
