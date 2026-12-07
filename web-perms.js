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
 * (dirs 775 / files 664). Missing dirs are skipped. Uses plain chgrp, which
 * works because install.sh puts the agent user in the web group; a failure
 * throws with the usermod command that fixes it.
 */
async function makeWebWritable(baseDir, dirs, log, { groupFile, run = execFileAsync } = {}) {
    const targets = dirs.map((d) => path.join(baseDir, d)).filter((d) => fs.existsSync(d));
    if (targets.length === 0) return null;
    const webGroup = detectWebGroup(groupFile);
    if (!webGroup) {
        throw new Error('No web server group (www-data/nginx/apache) found on this server; is nginx and PHP-FPM installed?');
    }
    try {
        for (const dir of targets) {
            await run('chgrp', ['-R', webGroup, dir]);
            await run('find', [dir, '-type', 'd', '-exec', 'chmod', '775', '{}', '+']);
            await run('find', [dir, '-type', 'f', '-exec', 'chmod', '664', '{}', '+']);
        }
    } catch (err) {
        const user = os.userInfo().username;
        const msg = `Could not make ${dirs.join(', ')} writable by the ${webGroup} group (${String(err.stderr || err.message).trim().split('\n')[0]}). ` +
            `Run "sudo usermod -aG ${webGroup} ${user}" and restart the agent (sudo systemctl restart proplay-agent), then redeploy.`;
        log(msg);
        throw new Error(msg);
    }
    return webGroup;
}

module.exports = { detectWebGroup, makeWebWritable, WEB_GROUPS };
