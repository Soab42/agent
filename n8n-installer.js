'use strict';

/**
 * N8N_INSTALL — the 1-click n8n installer.
 *
 * n8n runs from its official Docker image, the install n8n itself recommends.
 * The installer writes a docker-compose.yml into a release dir under
 * <base>/releases, points `current` at it (the layout deploys use) and starts it
 * through docker-manager.js, the same code that later restarts and deletes
 * DOCKER sites. It waits for n8n's /healthz and then adds an nginx vhost that
 * proxies the domain to 127.0.0.1:<site port>. The owner account is created by
 * n8n's own first-run screen afterwards.
 *
 * Workflows, credentials and the encryption key n8n generates on first start
 * live in a named Docker volume with a random suffix, so a new install never
 * picks up the data of an earlier site that had the same name.
 *
 * Progress goes back as `installer:response` messages: {task_id, log} lines
 * while it runs, then one {task_id, done: true, success, error?, data?}.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { sanitizeFileName } = require('./vhost-manager');
const { startOrRestartContainer, removeContainer, composeProjectName } = require('./docker-manager');
const { writeVhost, switchCurrent, readCurrent } = require('./wordpress-installer');

const execFileAsync = promisify(execFile);

const NGINX_CONF_DIR = process.env.NGINX_CONF_DIR || '/etc/nginx/sites-enabled';
const N8N_IMAGE = 'docker.n8n.io/n8nio/n8n:latest';
const COMPOSE_FILE = 'docker-compose.yml';
const HEALTH_TIMEOUT_MS = 3 * 60 * 1000;

const RELEASE_ID_RE = /^[A-Za-z0-9_.\-]+$/;
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const DOMAIN_RE = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

function validate(payload) {
    const { site_name, domain, base_path, release_id, port } = payload;
    if (!base_path || !path.isAbsolute(base_path) || /[;{}\n\r\0]/.test(base_path) || base_path.split('/').includes('..')) {
        throw new Error(`Invalid base path: ${base_path}`);
    }
    if (!domain || !DOMAIN_RE.test(domain)) throw new Error(`Invalid domain: ${domain}`);
    if (!release_id || !RELEASE_ID_RE.test(release_id)) throw new Error('Invalid release id');
    if (!site_name || !SAFE_NAME_RE.test(site_name)) throw new Error(`Invalid site name: ${site_name}`);
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error(`Invalid port for n8n: ${port}`);
    // Throws on anything that is not a plain file name.
    sanitizeFileName(`${site_name}.conf`, NGINX_CONF_DIR);
}

/** Docker Engine and the compose plugin, usable by the agent user without sudo. */
async function checkDocker() {
    const user = os.userInfo().username;
    try {
        await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}']);
    } catch (err) {
        const out = `${err.stderr || ''}${err.message || ''}`;
        if (err.code === 'ENOENT') {
            throw new Error(
                'Docker is not installed on this server. Install Docker Engine with the compose plugin ' +
                `(https://docs.docker.com/engine/install/), run "sudo usermod -aG docker ${user}", ` +
                'restart the agent (sudo systemctl restart proplay-agent) and retry.',
            );
        }
        if (/permission denied/i.test(out)) {
            throw new Error(
                `The agent user "${user}" cannot use Docker. Run "sudo usermod -aG docker ${user}", ` +
                'restart the agent (sudo systemctl restart proplay-agent) and retry.',
            );
        }
        throw new Error(`Docker is not running on this server (${out.trim().split('\n')[0]}). Start it with "sudo systemctl start docker".`);
    }
    try {
        await execFileAsync('docker', ['compose', 'version']);
    } catch {
        throw new Error('The Docker Compose plugin is missing. Install it (apt install docker-compose-plugin) and retry.');
    }
}

/**
 * Plain strings only: every value is validated above (domain, port) or made
 * here (volume name), so nothing in it needs YAML quoting rules.
 * `https` follows the site's SSL state at install time: without a certificate
 * n8n must not insist on secure cookies, or its login page would refuse to work.
 */
function composeFile({ domain, port, https, volume }) {
    const protocol = https ? 'https' : 'http';
    const env = [
        `N8N_HOST=${domain}`,
        'N8N_PORT=5678',
        `N8N_PROTOCOL=${protocol}`,
        `WEBHOOK_URL=${protocol}://${domain}/`,
        // nginx sits in front and sends X-Forwarded-*.
        'N8N_PROXY_HOPS=1',
        ...(https ? [] : ['N8N_SECURE_COOKIE=false']),
        // Both are n8n 2.x defaults; set explicitly because the image is
        // :latest, so a default flip can't silently loosen them. (Task
        // runners are always on in 2.x; N8N_RUNNERS_ENABLED is deprecated.)
        'N8N_BLOCK_ENV_ACCESS_IN_NODE=true',
        'N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true',
        'NODE_ENV=production',
    ];
    return `# Generated by Proplay's n8n installer.
# Edit and use Restart in Proplay to apply. Data lives in the ${volume} volume.
services:
  n8n:
    image: ${N8N_IMAGE}
    restart: unless-stopped
    ports:
      # Proplay exports PORT (the site's port) on restart.
      - "127.0.0.1:\${PORT:-${port}}:5678"
    environment:
${env.map((e) => `      - ${e}`).join('\n')}
    volumes:
      - n8n_data:/home/node/.n8n

volumes:
  n8n_data:
    name: ${volume}
`;
}

function probeHealth(port) {
    return new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 5000 }, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.on('timeout', () => req.destroy());
        req.on('error', () => resolve(false));
    });
}

async function waitHealthy(port, projectName) {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (await probeHealth(port)) return;
        await new Promise((r) => setTimeout(r, 3000));
    }
    let logs = '';
    try {
        const { stdout, stderr } = await execFileAsync('docker', ['compose', '-p', projectName, 'logs', '--tail', '30', '--no-color']);
        logs = `${stdout}${stderr}`.trim();
    } catch { /* the timeout is the error that matters */ }
    throw new Error(`n8n did not become healthy within ${HEALTH_TIMEOUT_MS / 60000} minutes.${logs ? `\n${logs}` : ''}`);
}

async function installN8n(payload, log) {
    validate(payload);
    const { site_name, domain, base_path, release_id } = payload;
    const port = Number(payload.port);
    const https = payload.https === true;
    const volume = `proplay-n8n-${composeProjectName(site_name)}-${crypto.randomBytes(4).toString('hex')}`;
    const projectName = composeProjectName(`${site_name}-${port}`);

    log('Checking Docker and Docker Compose...');
    await checkDocker();

    let currentLink;
    let previousCurrent = null;
    let started = false;
    const releaseDir = path.join(base_path, 'releases', release_id);
    try {
        fs.mkdirSync(releaseDir, { recursive: true });
        fs.writeFileSync(path.join(releaseDir, COMPOSE_FILE), composeFile({ domain, port, https, volume }), { mode: 0o644 });
        log(`Wrote ${COMPOSE_FILE} (${https ? 'https' : 'http'}://${domain}, data volume ${volume}).`);

        log('Pointing current at the new release...');
        previousCurrent = readCurrent(base_path);
        currentLink = switchCurrent(base_path, releaseDir);

        // Pulled on its own first: compose only prints once it finishes, and a
        // first pull of the image can take a few minutes.
        log(`Pulling ${N8N_IMAGE} (this can take a few minutes on the first install)...`);
        await execFileAsync('docker', ['pull', '--quiet', N8N_IMAGE], { maxBuffer: 10 * 1024 * 1024 });

        log('Starting the n8n container...');
        started = true;
        await startOrRestartContainer(
            { site_name, port, docker_file: COMPOSE_FILE, project_dir: currentLink },
            log,
        );

        log('Waiting for n8n to answer on /healthz...');
        await waitHealthy(port, projectName);

        log('Configuring nginx...');
        await writeVhost({ site_name, domain, currentLink, template: 'N8N', port }, log);
    } catch (err) {
        // Leave nothing half-made: no container, no data volume, `current` back where it was.
        if (started) {
            await removeContainer({ site_name, port }, () => {}).catch(() => {});
            await execFileAsync('docker', ['volume', 'rm', volume]).catch(() => {});
        }
        if (currentLink) {
            try {
                if (previousCurrent) switchCurrent(base_path, previousCurrent);
                else fs.rmSync(currentLink, { force: true });
            } catch { /* best-effort */ }
        }
        fs.rmSync(releaseDir, { recursive: true, force: true });
        throw err;
    }

    return { releaseDir, currentLink, volume, https };
}

async function handleN8nInstall(task, socket) {
    const { task_id, payload = {} } = task;
    const log = (line) => socket.emit('installer:response', { task_id, log: line });

    try {
        const data = await installN8n(payload, log);
        socket.emit('installer:response', { task_id, done: true, success: true, data });
    } catch (err) {
        console.error(`n8n install failed: ${err.message}`);
        socket.emit('installer:response', { task_id, done: true, success: false, error: err.message });
    }
}

// A registry image reference, as written after `image:`; never an option.
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._\/:@-]{0,254}$/;

/** The image the site's docker-compose.yml runs; a pinned tag the user set is respected. */
function readComposeImage(composePath) {
    let text;
    try {
        text = fs.readFileSync(composePath, 'utf8');
    } catch {
        throw new Error(`${composePath} is missing; was this site set up by the n8n installer?`);
    }
    const m = text.match(/^\s*image:\s*["']?([^\s"'#]+)/m);
    if (!m || !IMAGE_RE.test(m[1])) throw new Error(`Could not find a valid image: line in ${composePath}.`);
    return m[1];
}

async function dockerOut(args) {
    try {
        const { stdout } = await execFileAsync('docker', args);
        return stdout.trim();
    } catch {
        return '';
    }
}

/** Id of the image the running n8n container was created from, or '' if there is none. */
async function runningImageId(projectName) {
    const containerId = (await dockerOut(['compose', '-p', projectName, 'ps', '-q', 'n8n'])).split('\n')[0];
    return containerId ? dockerOut(['inspect', '--format', '{{.Image}}', containerId]) : '';
}

async function n8nVersion(projectName) {
    return dockerOut(['compose', '-p', projectName, 'exec', '-T', 'n8n', 'n8n', '--version']);
}

/**
 * N8N_UPDATE: pulls the image named in the site's docker-compose.yml and, only
 * if that gives a different image than the one running, recreates the
 * container through docker-manager (as Restart does) and waits for /healthz.
 * The data volume is untouched. There is no automatic rollback: a newer n8n
 * migrates its database on first start, and older versions cannot open it.
 */
async function updateN8n(payload, log) {
    validate(payload);
    const { site_name, base_path } = payload;
    const port = Number(payload.port);
    const projectName = composeProjectName(`${site_name}-${port}`);
    const currentLink = path.join(base_path, 'current');

    await checkDocker();
    const image = readComposeImage(path.join(currentLink, COMPOSE_FILE));

    const before = await runningImageId(projectName);
    const beforeVersion = before ? await n8nVersion(projectName) : '';
    log(`Running: ${beforeVersion ? `n8n ${beforeVersion}` : 'no n8n container found'}.`);

    log(`Pulling ${image}...`);
    await execFileAsync('docker', ['pull', '--quiet', image], { maxBuffer: 10 * 1024 * 1024 });
    const pulled = await dockerOut(['image', 'inspect', '--format', '{{.Id}}', image]);
    if (!pulled) throw new Error(`Pulled ${image} but cannot inspect it.`);

    if (before && pulled === before) {
        log('n8n is already on the newest image; nothing to restart.');
        return { updated: false, version: beforeVersion || null };
    }

    log('Recreating the n8n container with the new image...');
    await startOrRestartContainer({ site_name, port, docker_file: COMPOSE_FILE, project_dir: currentLink }, log);

    log('Waiting for n8n to answer on /healthz...');
    await waitHealthy(port, projectName);

    const afterVersion = await n8nVersion(projectName);
    log(`n8n ${beforeVersion || '?'} → ${afterVersion || '?'}. Old image: ${before || 'none'}.`);
    // Old images are kept until pruned; `docker image prune` frees the space.
    return { updated: true, version: afterVersion || null, previousImage: before || null };
}

async function handleN8nUpdate(task, socket) {
    const { task_id, payload = {} } = task;
    const log = (line) => socket.emit('installer:response', { task_id, log: line });

    try {
        const data = await updateN8n(payload, log);
        socket.emit('installer:response', { task_id, done: true, success: true, data });
    } catch (err) {
        console.error(`n8n update failed: ${err.message}`);
        socket.emit('installer:response', { task_id, done: true, success: false, error: err.message });
    }
}

module.exports = { handleN8nInstall, handleN8nUpdate, composeFile, validate, readComposeImage };
