'use strict';

const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const runtimes = require('./runtimes');

// argv-array execFile (no shell) so nothing in site_name/port/pm2_instances/
// start_args can ever be reinterpreted as shell syntax — previously these
// were concatenated into a single string run via exec() (a shell), so e.g.
// start_args = "; curl evil|sh #" executed arbitrary commands.
async function runPm2(args, opts, pushLog) {
    if (pushLog) pushLog(`$ pm2 ${args.join(' ')}`);
    return execFileAsync('pm2', args, opts);
}

/**
 * For a runtime (Python/Go/Rust) site, PM2 runs the command through
 * `bash -c` (it does that for any script containing a space). Prefixing a
 * plain command with `exec` makes the app itself the PM2-managed process, so
 * stop/restart signals reach it instead of an intermediate bash. Commands
 * with shell operators are left alone — `exec` would only apply to the first.
 */
function shellWrap(cmd) {
    const trimmed = cmd.trim();
    if (/^exec\s/.test(trimmed) || /[;&|]/.test(trimmed)) return trimmed;
    return `exec ${trimmed}`;
}

async function startOrRestartPM2(payload, pushLog) {
    const { site_id, site_name, framework, port, start_cmd, start_args, pm2_instances, project_dir } = payload;

    pushLog(`⚙️  Managing PM2 process: ${site_id} (${site_name})...`);

    if (framework === 'LARAVEL' || framework === 'DOCKER') {
        // These have no PM2 process at all (php-fpm / docker). Reaching here
        // means a misrouted call — fail loudly rather than running `npm start`
        // inside a PHP or Docker project.
        throw new Error(`${framework} sites are not managed by PM2`);
    }

    const runtime = runtimes.runtimeOf(framework);
    let startCommand;
    let env = { ...process.env, PORT: String(port) };
    let instances = pm2_instances === 'max' ? 'max' : String(parseInt(pm2_instances, 10) || 1);

    if (runtime) {
        if (start_cmd && start_cmd.trim()) {
            startCommand = start_cmd.trim();
            const pinned = runtimes.pinnedPortMismatch(startCommand, port);
            if (pinned) {
                pushLog(`⚠️  The start command listens on port ${pinned}, but Nginx proxies to ${port}. Use $PORT in the command (e.g. --port $PORT) or clear it to use the detected default.`, 'stderr');
            }
        } else {
            const detected = runtimes.defaultStartCommand({ framework, projectDir: project_dir, instances: pm2_instances });
            startCommand = detected.cmd;
            pushLog(`🔎 Start command (auto-detected, ${detected.description}): ${startCommand}`);
        }
        startCommand = shellWrap(startCommand);
        env = runtimes.processEnv({ runtime, projectDir: project_dir, port, pushLog });
        // Several fork-mode copies of a non-Node server would all try to
        // bind the same port. Python concurrency comes from --workers in the
        // detected command (set from this same setting); Go/Rust are
        // multi-threaded already.
        if (instances !== '1') {
            pushLog(`ℹ️  ${framework} runs as one PM2 process${runtime === 'python' ? ' (instances are passed to the server as --workers)' : ''}.`);
            instances = '1';
        }
    } else if (framework === 'MCP_SERVER') {
        const mcp = require('./mcp');
        const mcpRuntime = mcp.resolveRuntime(payload.mcp_runtime, project_dir);
        startCommand = (start_cmd && start_cmd.trim())
            || mcp.defaultStartCmd({ runtime: mcpRuntime, entry: payload.mcp_entry, port });
        if (mcpRuntime === 'python') {
            startCommand = shellWrap(startCommand);
            // FastMCP does not load the site's .env itself.
            env = runtimes.processEnv({ runtime: 'python', projectDir: project_dir, port, pushLog });
        }
        // Set last, over any HOST in .env: nginx holds the bearer check, so a
        // server reachable from outside would bypass it.
        env.HOST = '127.0.0.1';
        // Sessions live in the process's memory: a second instance would
        // receive requests for sessions it never created.
        if (instances !== '1') {
            pushLog('ℹ️  MCP server: running 1 instance (sessions are held in process memory).');
            instances = '1';
        }
    } else {
        startCommand = start_cmd || (framework === 'NESTJS' ? 'node dist/main'
            : framework === 'NEXTJS' ? 'npm run start'
                : framework === 'REACT_SPA' ? `serve -s . -l ${port}`
                    : 'npm start');
    }

    try {
        await runPm2(['delete', String(site_id)], { cwd: project_dir }, pushLog);
    } catch (e) {
        // ignore if process doesn't exist under old name
    }

    // New naming convention: domain-port (fallback to site_id if site_name is missing)
    const pmName = site_name ? `${site_name}-${port}` : site_id;

    try {
        await runPm2(['delete', String(pmName)], { cwd: project_dir }, pushLog);
    } catch (e) {
        // ignore if process doesn't exist under new name
    }

    const extraArgs =
        typeof start_args === 'string' && start_args.trim()
            ? start_args.trim().split(/\s+/)
            : [];

    // PM2 replaces a spaced command's args with ['-c', cmd], which would
    // silently drop start_args — append them to the command instead. They
    // are split on whitespace and single-quoted, so they stay literal.
    if (runtime && extraArgs.length) {
        startCommand += ' ' + extraArgs.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    }

    const args = [
        'start', startCommand,
        '--name', String(pmName),
        '-i', instances,
        ...(!runtime && extraArgs.length ? ['--', ...extraArgs] : []),
    ];

    await runPm2(args, { cwd: project_dir, env }, pushLog);

    await runPm2(['save'], {}, pushLog);
}

module.exports = { startOrRestartPM2, shellWrap };
