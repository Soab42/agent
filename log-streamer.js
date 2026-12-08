'use strict';

const { spawn } = require('child_process');

const activeStreams = new Map();

// site_name becomes part of file paths (journalctl unit, nginx log
// file) and process names — keep them to a safe identifier charset so they
// can't be used for path traversal or (with shell:true below removed) shell
// injection.
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

function streamLogs(task, socket) {
    const { site_id, payload } = task;
    const { site_name, source, port } = payload; // source: 'app' | 'nginx' | 'nginx-error' | 'pm2' | 'docker'
    // PM2 processes (and Docker containers) are registered as <site_name>-<port>
    // (see pm2-manager.js); a bare site_name matches nothing.
    const validPort = Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535;
    const pm2Name = site_name && validPort ? `${site_name}-${Number(port)}` : (site_name || site_id);

    if (site_name && !SAFE_NAME_RE.test(site_name)) {
        console.error(`Invalid site_name for log stream: ${site_name}`);
        return;
    }

    // Kill existing stream for this site and source if any
    const streamKey = `${site_id}:${source}`;
    if (activeStreams.has(streamKey)) {
        activeStreams.get(streamKey).kill();
        activeStreams.delete(streamKey);
    }

    let proc;
    if (source === 'app') {
        proc = spawn('journalctl', ['-u', `${site_name}.service`, '-f', '-n', '200', '--output=cat'], { shell: false });
    } else if (source === 'pm2') {
        // PM2 logs for the specific site - use site_name since PM2 processes are named after the site
        proc = spawn('pm2', ['logs', pm2Name, '--lines', '200', '--no-color'], { shell: false });
    } else if (source === 'docker') {
        // A compose site's containers share a project label; a plain one is
        // the container named like the PM2 process would be.
        const { composeProjectName } = require('./docker-manager');
        const project = composeProjectName(pm2Name);
        proc = spawn('sh', ['-c',
            // Both names are validated against SAFE_NAME_RE / normalised above,
            // and passed as positional args — never interpolated into the script.
            'if docker ps -aq --filter "label=com.docker.compose.project=$2" | grep -q .; then '
            + 'exec docker compose -p "$2" logs -f --tail 200 --no-color; '
            + 'else exec docker logs -f --tail 200 "$1"; fi',
            'sh', pm2Name, project,
        ], { shell: false });
    } else if (source === 'nginx' || source === 'nginx-error') {
        // Named after the site, as nginx.js writes it into the config. -F goes
        // on with the new file after the logs were rotated.
        const kind = source === 'nginx' ? 'access' : 'error';
        proc = spawn('tail', ['-F', '-n', '200', `/var/log/nginx/${site_name}.${kind}.log`], { shell: false });
    } else {
        console.error(`Unknown log source: ${source}`);
        return;
    }

    activeStreams.set(streamKey, proc);

    proc.stdout.on('data', (data) => {
        const lines = data.toString().split('\n').filter(Boolean);
        for (const line of lines) {
            socket.emit('log:line', { siteId: site_id, message: line, source });
        }
    });

    proc.stderr.on('data', (data) => {
        // Keep it in the tab it belongs to. `docker logs` replays the
        // container's stderr here, and for the others it says why there is no
        // log to show (no such file, a rejected option).
        for (const message of data.toString().split('\n').filter(Boolean)) {
            socket.emit('log:line', { siteId: site_id, message, source });
        }
    });

    // Stop streaming when socket disconnects or explicitly stops
    const stop = () => proc.kill();
    socket.once('disconnect', stop);
    socket.once('stop:logs', stop);

    proc.on('close', () => {
        console.log(`Log stream closed for ${site_name} (${source})`);
        socket.off('disconnect', stop);
        socket.off('stop:logs', stop);
        // A newer stream may have taken the place. Forgetting that one would
        // leave its process running for ever.
        if (activeStreams.get(streamKey) === proc) activeStreams.delete(streamKey);
    });

    return proc;
}

module.exports = { streamLogs };
