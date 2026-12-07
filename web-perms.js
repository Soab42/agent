const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');

const execFileAsync = promisify(execFile);

const WEB_GROUPS = ['www-data', 'nginx', 'apache'];

/** The group php-fpm/nginx runs as on this server, or null when none exists. */
function detectWebGroup(groupFile = '/etc/group') {
    let lines;
    try { lines = fs.readFileSync(groupFile, 'utf8').split('\n'); } catch { return null; }
    return WEB_GROUPS.find((g) => lines.some((l) => l.startsWith(`${g}:`))) || null;
}

/**
 * Hands `dirs` (relative to `baseDir`) to the web server group, group-writable
 * (dirs 2775 / files 664). Missing dirs are skipped. Uses plain chgrp, which
 * works because install.sh puts the agent user in the web group; a failure
 * throws with the usermod command that fixes it.
 */
async function makeWebWritable(baseDir, dirs, log, { groupFile, run = execFileAsync, user } = {}) {
    // realpath: storage/ is a symlink to shared/storage, and chgrp -R / find
    // would otherwise change only the link, not what it points to.
    const targets = dirs.map((d) => path.join(baseDir, d)).filter((d) => fs.existsSync(d)).map((d) => fs.realpathSync(d));
    if (targets.length === 0) return null;
    const webGroup = detectWebGroup(groupFile);
    if (!webGroup) {
        throw new Error('No web server group (www-data/nginx/apache) found on this server; is nginx and PHP-FPM installed?');
    }
    // Only what the agent user owns: a shared storage dir also holds files
    // php-fpm wrote (sessions, uploads), which already belong to the web group
    // and which a non-owner may not chgrp or chmod.
    const me = user || os.userInfo().username;
    try {
        for (const dir of targets) {
            await run('find', [dir, '-user', me, '!', '-type', 'l', '-exec', 'chgrp', webGroup, '{}', '+']);
            // setgid: files created later (by php-fpm, artisan or a queue
            // worker) inherit the web group instead of their creator's.
            await run('find', [dir, '-user', me, '-type', 'd', '-exec', 'chmod', '2775', '{}', '+']);
            await run('find', [dir, '-user', me, '-type', 'f', '-exec', 'chmod', '664', '{}', '+']);
        }
    } catch (err) {
        const msg = `Could not make ${dirs.join(', ')} writable by the ${webGroup} group (${String(err.stderr || err.message).trim().split('\n')[0]}). ` +
            `Run "sudo usermod -aG ${webGroup} ${me}" and restart the agent (sudo systemctl restart proplay-agent), then redeploy.`;
        log(msg);
        throw new Error(msg);
    }
    return webGroup;
}

module.exports = { detectWebGroup, makeWebWritable, WEB_GROUPS };
