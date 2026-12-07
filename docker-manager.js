'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Same discipline as pm2-manager.js: argv-array spawn (no shell), so nothing
// in site_name/port/docker_file can ever be reinterpreted as shell syntax.
// Docker also gets these values as image tags, container names and bind-mount
// paths, so they are shape-checked before use as well.
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** Written next to the compose file when the site's port has to be published for it. */
const COMPOSE_OVERRIDE = '.proplay.compose.override.yml';

/** Seconds a fresh container must stay up before a deploy counts it as started. */
const SETTLE_MS = Number(process.env.PROPLAY_DOCKER_SETTLE_MS || 5000);

/**
 * Compose only accepts lowercase letters, digits, `-` and `_` in a project name
 * and rejects anything else, but site names are usually domains
 * ("app.example.com"). Plain containers keep the original name; only the
 * compose project is normalised, the same way in every function here.
 */
function composeProjectName(name) {
    return name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, '') || 'site';
}

function containerNameFor({ site_id, site_name, port }) {
    return site_name ? `${site_name}-${port}` : String(site_id);
}

/**
 * Turn the two failures every new Docker server hits into instructions:
 * no docker binary, and an agent user outside the `docker` group.
 */
function explainDockerError(err) {
    const text = `${err.message || ''}\n${err.output || ''}`;
    if (err.code === 'ENOENT') {
        return new Error('Docker is not installed on this server. Install Docker Engine (with the compose plugin) and redeploy.');
    }
    if (/permission denied.*docker(\.sock|\s+daemon)/i.test(text)) {
        const user = os.userInfo().username;
        return new Error(
            `The agent user "${user}" cannot reach the Docker daemon. On the server run `
            + `"sudo usermod -aG docker ${user}", then restart the agent (sudo systemctl restart proplay-agent) and redeploy.`,
        );
    }
    return err;
}

/**
 * Run `docker <args>`, streaming output to pushLog line by line (a long
 * image build is visible while it runs, not dumped at the end). Resolves
 * with the combined output.
 */
function runDocker(args, opts = {}, pushLog) {
    return new Promise((resolve, reject) => {
        if (pushLog) pushLog(`$ docker ${args.join(' ')}`);
        const proc = spawn('docker', args, {
            cwd: opts.cwd,
            // Plain BuildKit progress: one readable line per step instead of
            // a TTY progress UI that turns into noise in the deploy log.
            env: { BUILDKIT_PROGRESS: 'plain', ...(opts.env || process.env) },
            shell: false,
        });
        let out = '';
        const onData = (stream) => (d) => {
            const text = d.toString();
            out += text;
            if (out.length > 2 * 1024 * 1024) out = out.slice(-1024 * 1024);
            const line = text.trimEnd();
            if (pushLog && !opts.quiet && line.trim()) pushLog(line, stream);
        };
        proc.stdout.on('data', onData('stdout'));
        proc.stderr.on('data', onData('stderr'));
        proc.on('error', (err) => reject(explainDockerError(err)));
        proc.on('close', (code) => {
            if (code === 0) return resolve(out.trim());
            const err = new Error(`docker ${args[0]}${args[0] === 'compose' ? ` ${args.find((a) => ['up', 'down', 'build', 'config', 'ps', 'logs'].includes(a)) || ''}` : ''} failed with exit code ${code}`);
            err.output = out;
            reject(explainDockerError(err));
        });
    });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Port detection (pure)
// ---------------------------------------------------------------------------

function validPort(value) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/**
 * Ports from the Dockerfile's last EXPOSE (the final build stage's, in a
 * multi-stage file). `EXPOSE 8000/tcp 9000` → [8000, 9000]; variables are
 * skipped.
 */
function dockerfileExposedPorts(content) {
    if (!content) return [];
    let last = null;
    for (const line of content.split(/\r?\n/)) {
        const m = line.match(/^\s*EXPOSE\s+(.+)$/i);
        if (m) last = m[1];
    }
    if (!last) return [];
    return last.split(/\s+/)
        .filter((tok) => !/\/udp$/i.test(tok))
        .map((tok) => validPort(tok.replace(/\/tcp$/i, '')))
        .filter(Boolean);
}

/**
 * The port the app listens on *inside* the container. Nginx always proxies to
 * the site's host port; this is only what that host port is mapped to.
 *   1. PORT in the site's .env — the operator said so explicitly
 *   2. the site port itself, when the image exposes it (or exposes nothing:
 *      PORT is passed in, the convention most images follow)
 *   3. the image's exposed port (e.g. 80 for nginx, 8000 for a Python image)
 */
function pickContainerPort({ envPort, exposed = [], hostPort }) {
    const fromEnv = validPort(envPort);
    if (fromEnv) return { port: fromEnv, reason: 'PORT in the site .env' };
    if (!exposed.length) return { port: hostPort, reason: 'no EXPOSE in the image — the app must listen on $PORT' };
    if (exposed.includes(hostPort)) return { port: hostPort, reason: 'the image exposes the site port' };
    return { port: exposed[0], reason: `the image exposes ${exposed[0]}` };
}

/**
 * Decide how a compose project gets the site's port published, from the JSON
 * of `docker compose config`.
 *
 * Returns one of
 *   { action: 'none', service }                    — some service already publishes hostPort
 *   { action: 'override', service, containerPort } — publish hostPort for this service
 *   { action: 'unknown' }                          — no services in the file
 */
function planComposePublish(config, hostPort) {
    const services = (config && config.services) || {};
    const names = Object.keys(services);
    if (!names.length) return { action: 'unknown' };

    const portsOf = (svc) => (Array.isArray(svc.ports) ? svc.ports : []);
    for (const name of names) {
        if (portsOf(services[name]).some((p) => String(p.published) === String(hostPort))) {
            return { action: 'none', service: name };
        }
    }

    const preferred = ['web', 'app', 'api', 'server', 'frontend', 'nginx', 'proxy', 'site', 'http'];
    const byPreference = (list) => preferred.map((p) => list.find((n) => n === p)).find(Boolean) || list[0];
    const withPorts = names.filter((n) => portsOf(services[n]).length);
    const withExpose = names.filter((n) => Array.isArray(services[n].expose) && services[n].expose.length);
    const withBuild = names.filter((n) => services[n].build);
    const service = withPorts.length ? byPreference(withPorts)
        : withExpose.length ? byPreference(withExpose)
            : withBuild.length ? byPreference(withBuild)
                : byPreference(names);

    const svc = services[service];
    const firstPort = portsOf(svc).map((p) => validPort(p.target)).find(Boolean);
    const firstExpose = (svc.expose || []).map((e) => validPort(String(e).split('/')[0])).find(Boolean);
    return { action: 'override', service, containerPort: firstPort || firstExpose || null, replacesPorts: portsOf(svc).length > 0 };
}

/** Override file publishing hostPort → containerPort for one service on 127.0.0.1 only. */
function composeOverrideYaml({ service, hostPort, containerPort, supportsOverrideTag }) {
    // `!override` (Compose ≥ 2.24.4) replaces the service's own port list, so
    // a "80:80" in the file can't collide with Nginx on the host. Older
    // Compose can only append to it.
    const tag = supportsOverrideTag ? ' !override' : '';
    return [
        '# Generated by the Proplay agent on every deploy — do not edit.',
        '# Publishes the site port Nginx proxies to.',
        'services:',
        `  ${JSON.stringify(service)}:`,
        `    ports:${tag}`,
        `      - "127.0.0.1:${hostPort}:${containerPort}"`,
        '',
    ].join('\n');
}

/** "2.29.1" / "v2.24.4-desktop.1" → whether `!override` is understood. */
function composeSupportsOverrideTag(version) {
    const m = String(version || '').match(/(\d+)\.(\d+)\.(\d+)/);
    if (!m) return false;
    const [maj, min, patch] = m.slice(1).map(Number);
    if (maj !== 2) return maj > 2;
    if (min !== 24) return min > 24;
    return patch >= 4;
}

/**
 * Services that should come back after a reboot but whose compose file says
 * nothing about it. From the JSON of `docker compose config`, where an explicit
 * `restart: "no"` is present and an unset one is missing.
 *
 * Left out: services with a restart setting of their own, and one-off jobs that
 * others wait for (`service_completed_successfully`), which would run forever.
 */
function composeServicesWithoutRestart(config) {
    const services = (config && config.services) || {};
    const jobs = new Set();
    for (const svc of Object.values(services)) {
        for (const [dep, opts] of Object.entries(svc.depends_on || {})) {
            if (opts && opts.condition === 'service_completed_successfully') jobs.add(dep);
        }
    }
    return Object.keys(services).filter((name) => {
        const { restart, deploy } = services[name];
        return !restart && !(deploy && deploy.restart_policy) && !jobs.has(name);
    });
}

/** Find the compose file to use, if any. Returns a path relative to projectDir. */
function findComposeFile(projectDir, dockerFile) {
    if (dockerFile && /(^|[/\\])(docker-)?compose[^/\\]*\.ya?ml$/i.test(dockerFile)) {
        return fs.existsSync(path.join(projectDir, dockerFile)) ? dockerFile : null;
    }
    if (dockerFile) return null; // an explicit Dockerfile was requested
    for (const candidate of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
        if (fs.existsSync(path.join(projectDir, candidate))) return candidate;
    }
    return null;
}

function readDotEnv(projectDir) {
    try {
        return require('dotenv').parse(fs.readFileSync(path.join(projectDir, '.env')));
    } catch {
        return {};
    }
}

// ---------------------------------------------------------------------------
// Compose
// ---------------------------------------------------------------------------

async function startCompose({ name, composeFile, projectDir, hostPort }, pushLog) {
    pushLog(`📄 Using compose file ${composeFile}.`);
    const project = composeProjectName(name);
    // PORT is exported so a compose file written as "${PORT}:3000" publishes
    // the site port itself; the file's own .env still applies on top.
    const opts = { cwd: projectDir, env: { ...process.env, PORT: String(hostPort) } };
    const files = ['-f', composeFile];

    let config = null;
    try {
        config = JSON.parse(await runDocker(['compose', '-p', project, ...files, 'config', '--format', 'json'], { ...opts, quiet: true }, null));
    } catch (e) {
        pushLog(`⚠️  Could not read the resolved compose config (${e.message}); assuming it publishes port ${hostPort}.`, 'stderr');
    }

    const overridePath = path.join(projectDir, COMPOSE_OVERRIDE);
    fs.rmSync(overridePath, { force: true });
    let targetService = null;
    if (config) {
        const plan = planComposePublish(config, hostPort);
        if (plan.action === 'none') {
            targetService = plan.service;
            pushLog(`🔌 Service "${plan.service}" already publishes port ${hostPort}.`);
        } else if (plan.action === 'override') {
            targetService = plan.service;
            let containerPort = plan.containerPort;
            let reason = containerPort ? 'from the compose file' : null;
            if (!containerPort) {
                const build = config.services[plan.service].build;
                if (build && build.context) {
                    const df = path.resolve(build.context, build.dockerfile || 'Dockerfile');
                    const exposed = dockerfileExposedPorts(fs.existsSync(df) ? fs.readFileSync(df, 'utf8') : '');
                    if (exposed.length) { containerPort = exposed[0]; reason = 'from its Dockerfile EXPOSE'; }
                }
            }
            if (!containerPort) { containerPort = hostPort; reason = 'no port declared — the app must listen on $PORT'; }

            let supportsTag = false;
            try {
                supportsTag = composeSupportsOverrideTag(await runDocker(['compose', 'version', '--short'], { quiet: true }, null));
            } catch { /* very old compose */ }
            fs.writeFileSync(overridePath, composeOverrideYaml({ service: plan.service, hostPort, containerPort, supportsOverrideTag: supportsTag }));
            files.push('-f', COMPOSE_OVERRIDE);
            pushLog(`🔌 Publishing 127.0.0.1:${hostPort} → ${plan.service}:${containerPort} (${reason}).`);
            if (plan.replacesPorts && !supportsTag) {
                pushLog(`⚠️  Compose is older than 2.24.4, so "${plan.service}" also keeps the ports from ${composeFile}. Remove host ports there if they clash with Nginx (80/443).`, 'stderr');
            } else if (plan.replacesPorts) {
                pushLog(`ℹ️  The ports listed for "${plan.service}" in ${composeFile} are replaced, so they can't collide with Nginx or other sites.`);
            }
        }
    }

    const base = ['compose', '-p', project, ...files];
    try {
        await runDocker([...base, 'down', '--remove-orphans'], { ...opts, quiet: true }, null);
    } catch (e) {
        // Nothing running yet on a first deploy — not an error.
    }
    await runDocker([...base, 'up', '-d', '--build', '--remove-orphans'], opts, pushLog);

    // `up -d` returns as soon as containers are created. Give them a moment,
    // then fail the deploy if the service Nginx proxies to has already died.
    await sleep(SETTLE_MS);
    let states = '';
    try {
        states = await runDocker([...base, 'ps', '-a', '--format', '{{.Service}}\t{{.State}}\t{{.Status}}\t{{.ID}}'], { ...opts, quiet: true }, null);
    } catch { /* best effort */ }
    const needsRestart = new Set(composeServicesWithoutRestart(config));
    const toUpdate = [];
    for (const line of states.split('\n').filter(Boolean)) {
        const [svc, state, status, id] = line.split('\t');
        if (state === 'running' && id && needsRestart.has(svc)) toUpdate.push({ svc, id });
        if (state !== 'running') {
            pushLog(`${svc === targetService ? '❌' : 'ℹ️ '} Service "${svc}" is ${state} (${status}).`, svc === targetService ? 'stderr' : 'stdout');
        }
        if (svc === targetService && state !== 'running') {
            let logs = '';
            try { logs = await runDocker([...base, 'logs', '--tail', '50', svc], { ...opts, quiet: true }, null); } catch { /* none */ }
            if (logs) pushLog(logs, 'stderr');
            throw new Error(`Service "${svc}" stopped right after starting (${status}). Its last log lines are above.`);
        }
    }

    // Without a restart policy the containers stay down after a reboot. Set here
    // and not in the override file: only now is it known which services keep
    // running (a migration that has finished must not be started again), and a
    // policy during the check above would let a crash loop pass as running.
    if (toUpdate.length) {
        const names = [...new Set(toUpdate.map((c) => c.svc))].map((n) => `"${n}"`).join(', ');
        try {
            await runDocker(['update', '--restart', 'unless-stopped', ...toUpdate.map((c) => c.id)], { quiet: true }, null);
            pushLog(`🔁 ${names} will start again after a reboot or crash. To change that, set "restart" in ${composeFile}.`);
        } catch (e) {
            pushLog(`⚠️  Could not set a restart policy on ${names} (${e.message}). Add "restart: unless-stopped" in ${composeFile}, or the site stays down after a reboot.`, 'stderr');
        }
    }
    pushLog(`✅ Compose project ${project} is up.`);
}

// ---------------------------------------------------------------------------
// Single container
// ---------------------------------------------------------------------------

async function imageExposedPorts(tag) {
    try {
        const raw = await runDocker(['image', 'inspect', '--format', '{{json .Config.ExposedPorts}}', tag], { quiet: true }, null);
        const obj = JSON.parse(raw || 'null') || {};
        return Object.keys(obj)
            .filter((k) => !/\/udp$/i.test(k))
            .map((k) => validPort(k.split('/')[0]))
            .filter(Boolean);
    } catch {
        return [];
    }
}

async function startContainer({ name, dockerfile, projectDir, hostPort }, pushLog) {
    if (!fs.existsSync(path.join(projectDir, dockerfile))) {
        throw new Error(`No compose file and no ${dockerfile} found in ${projectDir} — a Docker site needs one of them.`);
    }

    const tag = `proplay/${name}:latest`.toLowerCase();
    const label = `proplay.site=${name}`;
    pushLog(`🔨 Building image ${tag} from ${dockerfile}...`);
    await runDocker(['build', '-f', dockerfile, '-t', tag, '--label', label, '.'], { cwd: projectDir }, pushLog);

    const dotEnv = readDotEnv(projectDir);
    const exposed = await imageExposedPorts(tag);
    const { port: containerPort, reason } = pickContainerPort({ envPort: dotEnv.PORT, exposed, hostPort });
    pushLog(`🔌 Publishing 127.0.0.1:${hostPort} → container port ${containerPort} (${reason}).`);

    // Replace rather than restart: the new release is a new image.
    try {
        await runDocker(['rm', '-f', name], { cwd: projectDir, quiet: true }, null);
    } catch (e) {
        // No previous container — first deploy.
    }

    await runDocker([
        'run', '-d',
        '--name', name,
        '--label', label,
        '--restart', 'unless-stopped',
        '-p', `127.0.0.1:${hostPort}:${containerPort}`,
        // Databases and Redis on this server are reachable from the container
        // as host.docker.internal (127.0.0.1 inside it is the container).
        '--add-host', 'host.docker.internal:host-gateway',
        // The release's shared .env is symlinked into the project dir by the
        // deploy, so the container gets the same env every other framework
        // does. -e PORT comes after it, matching the published mapping.
        ...(fs.existsSync(path.join(projectDir, '.env')) ? ['--env-file', '.env'] : []),
        '-e', `PORT=${containerPort}`,
        tag,
    ], { cwd: projectDir }, pushLog);

    await sleep(SETTLE_MS);
    let state = '';
    try {
        state = await runDocker(['inspect', '--format', '{{.State.Status}}\t{{.State.ExitCode}}\t{{.RestartCount}}', name], { quiet: true }, null);
    } catch { /* best effort */ }
    const [status, exitCode, restarts] = state.split('\t');
    if (status && (status !== 'running' || Number(restarts) > 0)) {
        let logs = '';
        try { logs = await runDocker(['logs', '--tail', '50', name], { quiet: true }, null); } catch { /* none */ }
        if (logs) pushLog(logs, 'stderr');
        throw new Error(`Container ${name} is ${status === 'running' ? 'restarting' : status} (exit code ${exitCode}) right after starting. Its last log lines are above.`);
    }

    // Each deploy re-tags :latest, leaving the previous image dangling.
    try {
        await runDocker(['image', 'prune', '-f', '--filter', `label=${label}`], { quiet: true }, null);
    } catch { /* not important */ }

    pushLog(`✅ Container ${name} is running on 127.0.0.1:${hostPort}.`);
}

/**
 * Bring a Docker site up for the freshly-symlinked release.
 *
 * Two runtimes, in order of preference:
 *  1. a compose file in the release  -> `docker compose up -d --build`
 *  2. a Dockerfile                   -> `docker build` + `docker run`
 *
 * Either way the site ends up published on 127.0.0.1:<site port>, which is
 * what the generated nginx vhost proxies to — whatever port the app uses
 * inside its container.
 */
async function startOrRestartContainer(payload, pushLog) {
    const { site_id, site_name, port, docker_file, project_dir } = payload;

    const name = containerNameFor({ site_id, site_name, port });
    if (!SAFE_NAME_RE.test(name)) {
        throw new Error(`Unsafe container name derived from site: ${name}`);
    }
    const hostPort = validPort(port);
    if (!hostPort) {
        throw new Error(`Invalid port for Docker site: ${port}`);
    }
    if (docker_file && (path.isAbsolute(docker_file) || docker_file.split(/[/\\]/).includes('..'))) {
        throw new Error(`docker_file must be a path inside the repo: ${docker_file}`);
    }

    pushLog(`🐳 Managing Docker container: ${name}...`);

    const composeFile = findComposeFile(project_dir, docker_file);
    if (composeFile) {
        await startCompose({ name, composeFile, projectDir: project_dir, hostPort }, pushLog);
    } else {
        await startContainer({ name, dockerfile: docker_file || 'Dockerfile', projectDir: project_dir, hostPort }, pushLog);
    }
}

/** Tear a Docker site down — used by SITE_DELETE. Never throws. */
async function removeContainer(payload, pushLog) {
    const name = containerNameFor(payload);
    if (!SAFE_NAME_RE.test(name)) return;
    const log = pushLog || (() => {});
    try {
        // --rmi local drops images compose built for this site, not pulled ones.
        await runDocker(['compose', '-p', composeProjectName(name), 'down', '--remove-orphans', '--rmi', 'local'], { quiet: true }, log);
    } catch (e) { /* not a compose site */ }
    try {
        await runDocker(['rm', '-f', name], { quiet: true }, log);
    } catch (e) { /* already gone */ }
    try {
        await runDocker(['image', 'rm', '-f', `proplay/${name}:latest`.toLowerCase()], { quiet: true }, null);
    } catch (e) { /* no image */ }
}

/** Status + recent logs for one site's container(s) — compose projects included. */
async function containerStatus(payload, pushLog) {
    const { lines = 100 } = payload;
    const name = containerNameFor(payload);
    if (!SAFE_NAME_RE.test(name)) throw new Error(`Unsafe container name: ${name}`);

    const filters = [
        ['--filter', `name=^${name}$`],
        ['--filter', `label=com.docker.compose.project=${composeProjectName(name)}`],
    ];
    let ps = '';
    for (const filter of filters) {
        try {
            ps = await runDocker(['ps', '-a', ...filter, '--format', '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Ports}}\t{{.Image}}'], { quiet: true }, pushLog);
        } catch (e) {
            return { running: false, error: e.message };
        }
        if (ps) break;
    }
    const [cname, state, status, ports, image] = (ps.split('\n')[0] || '').split('\t');
    let logs = '';
    if (cname) {
        try {
            logs = await runDocker(['logs', '--tail', String(Number(lines) || 100), cname], { quiet: true }, null);
        } catch (e) {
            logs = '';
        }
    }
    return { name: cname || name, running: state === 'running', state: state || 'missing', status, ports, image, logs };
}

module.exports = {
    startOrRestartContainer,
    removeContainer,
    containerStatus,
    composeProjectName,
    containerNameFor,
    runDocker,
    // pure helpers, exported for tests
    dockerfileExposedPorts,
    pickContainerPort,
    planComposePublish,
    composeOverrideYaml,
    composeSupportsOverrideTag,
    composeServicesWithoutRestart,
    findComposeFile,
};
