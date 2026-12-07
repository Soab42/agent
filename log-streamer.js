'use strict';

const { spawn } = require('child_process');

const activeStreams = new Map();

// site_name/domain become part of file paths (journalctl unit, nginx log
// file) and process names — keep them to a safe identifier charset so they
// can't be used for path traversal or (with shell:true below removed) shell
// injection.
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

function streamLogs(task, socket) {
    const { site_id, payload } = task;
    const { site_name, source, domain, port } = payload; // source: 'app' | 'nginx' | 'pm2' | 'docker'
    // PM2 processes (and Docker containers) are registered as <site_name>-<port>
    // (see pm2-manager.js); a bare site_name matches nothing.
    const validPort = Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535;
    const pm2Name = site_name && validPort ? `${site_name}-${Number(port)}` : (site_name || site_id);

    if (site_name && !SAFE_NAME_RE.test(site_name)) {
        console.error(`Invalid site_name for log stream: ${site_name}`);
        return;
    }
    if (domain && !SAFE_NAME_RE.test(domain)) {
        console.error(`Invalid domain for log stream: ${domain}`);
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
        proc = spawn('pm2', ['logs', pm2Name, '--lines', '200', '--no-colors'], { shell: false });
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
    } else if (source === 'nginx') {
        const logFile = `/var/log/nginx/${domain || site_name}.access.log`;
        proc = spawn('tail', ['-f', '-n', '200', logFile], { shell: false });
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
        // `docker logs` replays the container's stderr on its own stderr —
        // that is app output, not a streaming error, so keep it in the tab.
        const lines = source === 'docker' ? data.toString().split('\n').filter(Boolean) : [data.toString().trim()];
        for (const message of lines) {
            socket.emit('log:line', { siteId: site_id, message, source: source === 'docker' ? 'docker' : 'stderr' });
        }
    });

    proc.on('close', () => {
        console.log(`Log stream closed for ${site_name} (${source})`);
        activeStreams.delete(streamKey);
    });

    // Stop streaming when socket disconnects or explicitly stops
    const cleanup = () => {
        proc.kill();
        activeStreams.delete(streamKey);
    };

    socket.on('disconnect', cleanup);
    socket.once('stop:logs', cleanup);

    return proc;
}

module.exports = { streamLogs };
