'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

// Same discipline as pm2-manager.js: argv-array execFile (no shell), so nothing
// in site_name/port/docker_file can ever be reinterpreted as shell syntax.
// Docker also gets these values as image tags, container names and bind-mount
// paths, so they are shape-checked before use as well.
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * Compose only accepts lowercase letters, digits, `-` and `_` in a project name
 * and rejects anything else, but site names are usually domains
 * ("app.example.com"). Plain containers keep the original name; only the
 * compose project is normalised, the same way in every function here.
 */
function composeProjectName(name) {
    return name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, '') || 'site';
}

async function runDocker(args, opts, pushLog) {
    if (pushLog) pushLog(`$ docker ${args.join(' ')}`);
    const { stdout, stderr } = await execFileAsync('docker', args, { maxBuffer: 10 * 1024 * 1024, ...opts });
    const out = [stdout, stderr].filter(Boolean).join('').trim();
    if (out && pushLog) pushLog(out);
    return out;
}

/** Find the compose file to use, if any. Returns a path relative to projectDir. */
function findComposeFile(projectDir, dockerFile) {
    if (dockerFile && /(^|[/\\])docker-compose[^/\\]*\.ya?ml$/i.test(dockerFile)) {
        return fs.existsSync(path.join(projectDir, dockerFile)) ? dockerFile : null;
    }
    if (dockerFile) return null; // an explicit Dockerfile was requested
    for (const candidate of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
        if (fs.existsSync(path.join(projectDir, candidate))) return candidate;
    }
    return null;
}

/**
 * Bring a Docker site up for the freshly-symlinked release.
 *
 * Two runtimes, in order of preference:
 *  1. a compose file in the release  -> `docker compose up -d --build`
 *  2. a Dockerfile                   -> `docker build` + `docker run -p <port>:<port>`
 *
 * Either way the site ends up listening on the allocated host port, which is
 * what the generated nginx vhost proxies to.
 */
async function startOrRestartContainer(payload, pushLog) {
    const { site_id, site_name, port, docker_file, project_dir } = payload;

    const name = site_name ? `${site_name}-${port}` : String(site_id);
    if (!SAFE_NAME_RE.test(name)) {
        throw new Error(`Unsafe container name derived from site: ${name}`);
    }
    const hostPort = Number(port);
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
        throw new Error(`Invalid port for Docker site: ${port}`);
    }
    if (docker_file && (path.isAbsolute(docker_file) || docker_file.split(/[/\\]/).includes('..'))) {
        throw new Error(`docker_file must be a path inside the repo: ${docker_file}`);
    }

    pushLog(`🐳 Managing Docker container: ${name}...`);

    const composeFile = findComposeFile(project_dir, docker_file);

    if (composeFile) {
        pushLog(`📄 Using compose file ${composeFile}.`);
        // -p keeps each site's compose project isolated from every other site
        // on the box. PORT is exported so the compose file can publish it.
        const opts = { cwd: project_dir, env: { ...process.env, PORT: String(hostPort) } };
        const base = ['compose', '-p', composeProjectName(name), '-f', composeFile];
        try {
            await runDocker([...base, 'down', '--remove-orphans'], opts, pushLog);
        } catch (e) {
            // Nothing running yet on a first deploy — not an error.
        }
        await runDocker([...base, 'up', '-d', '--build', '--remove-orphans'], opts, pushLog);
        pushLog(`✅ Compose project ${name} is up.`);
        return;
    }

    const dockerfile = docker_file || 'Dockerfile';
    if (!fs.existsSync(path.join(project_dir, dockerfile))) {
        throw new Error(`No compose file and no ${dockerfile} found in ${project_dir} — a Docker site needs one of them.`);
    }

    const tag = `proplay/${name}:latest`.toLowerCase();
    pushLog(`🔨 Building image ${tag} from ${dockerfile}...`);
    await runDocker(['build', '-f', dockerfile, '-t', tag, '.'], { cwd: project_dir }, pushLog);

    // Replace rather than restart: the new release is a new image.
    try {
        await runDocker(['rm', '-f', name], { cwd: project_dir }, pushLog);
    } catch (e) {
        // No previous container — first deploy.
    }

    await runDocker([
        'run', '-d',
        '--name', name,
        '--restart', 'unless-stopped',
        '-p', `127.0.0.1:${hostPort}:${hostPort}`,
        '-e', `PORT=${hostPort}`,
        // The release's shared .env is symlinked into the project dir by the
        // deploy, so the container gets the same env every other framework does.
        ...(fs.existsSync(path.join(project_dir, '.env')) ? ['--env-file', '.env'] : []),
        tag,
    ], { cwd: project_dir }, pushLog);

    pushLog(`✅ Container ${name} is running on 127.0.0.1:${hostPort}.`);
}

/** Tear a Docker site down — used by SITE_DELETE. Never throws. */
async function removeContainer(payload, pushLog) {
    const { site_id, site_name, port } = payload;
    const name = site_name ? `${site_name}-${port}` : String(site_id);
    if (!SAFE_NAME_RE.test(name)) return;
    try {
        await runDocker(['compose', '-p', composeProjectName(name), 'down', '--remove-orphans'], {}, pushLog);
    } catch (e) { /* not a compose site */ }
    try {
        await runDocker(['rm', '-f', name], {}, pushLog);
    } catch (e) { /* already gone */ }
}

/** Status + recent logs for one site's container — drives the dashboard page. */
async function containerStatus(payload, pushLog) {
    const { site_id, site_name, port, lines = 100 } = payload;
    const name = site_name ? `${site_name}-${port}` : String(site_id);
    if (!SAFE_NAME_RE.test(name)) throw new Error(`Unsafe container name: ${name}`);

    let ps = '';
    try {
        ps = await runDocker(
            ['ps', '-a', '--filter', `name=^${name}`, '--format', '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Ports}}\t{{.Image}}'],
            {}, pushLog,
        );
    } catch (e) {
        return { running: false, error: e.message };
    }
    let logs = '';
    try {
        logs = await runDocker(['logs', '--tail', String(Number(lines) || 100), name], {}, null);
    } catch (e) {
        logs = '';
    }
    const [, state, status, ports, image] = (ps.split('\n')[0] || '').split('\t');
    return { name, running: state === 'running', state: state || 'missing', status, ports, image, logs };
}

module.exports = { startOrRestartContainer, removeContainer, containerStatus, composeProjectName, runDocker };
