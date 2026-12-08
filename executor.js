'use strict';

const { execSync, execFile, spawn } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');
const { generateNginxConfig, carryOverVhost } = require('./nginx');
const { acquireFromUpload, acquireFromServerPath } = require('./artifact');
const releaseStore = require('./release-store');
const { RUN_DEPLOY_SCRIPT, prepareDeployScript, assertStillAt } = require('./deploy-script');
const { planBuildSteps, defaultBuildCmd } = require('./build-plan');
const runtimes = require('./runtimes');
const { makeWebWritable } = require('./web-perms');
const { linkSharedStorage } = require('./laravel-storage');

const execFileAsync = promisify(execFile);

const NGINX_CONF_DIR = process.env.NGINX_CONF_DIR || '/etc/nginx/sites-enabled';

const SITES_ROOT = process.env.SITES_ROOT || '/var/www';

// site_name/release_id/branch all end up in file paths, nginx config
// filenames, and PM2 process names — validating them once up front (see
// assertSafe* below) closes off path/command injection across every
// downstream use, rather than re-validating (or forgetting to) at each spot.
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9_./-]+$/;

function assertSafeName(value, label) {
    if (!value || typeof value !== 'string' || !SAFE_NAME_RE.test(value)) {
        throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
    }
    return value;
}

function assertSafeBranch(value) {
    if (!value || typeof value !== 'string' || !SAFE_BRANCH_RE.test(value)) {
        throw new Error(`Invalid branch: ${JSON.stringify(value)}`);
    }
    return value;
}

/** Strip any embedded credential (see buildCloneUrl) before this ever hits a log line. */
function redactUrl(url) {
    try {
        const u = new URL(url);
        if (u.username) u.username = '***';
        u.password = '';
        return u.toString();
    } catch {
        return url;
    }
}

// `cmd` here is always a hardcoded literal ('pnpm'/'yarn'), never user input.
function hasCommand(cmd) {
    try {
        execSync(`command -v ${cmd} > /dev/null 2>&1`);
        return true;
    } catch (e) {
        return false;
    }
}

function log(socket, deployId, siteId, message, stream = 'stdout') {
    console.log(`[${stream}] ${message}`);
    socket.emit('deploy:log', { deployId, siteId, message, stream });
}

async function execCmd(cmd, cwd, pushLog, socket, deployId, siteId, extraEnv = {}) {
    return new Promise((resolve, reject) => {
        pushLog(`$ ${cmd}`);
        const parts = cmd.split(' ');
        const proc = spawn(parts[0], parts.slice(1), {
            cwd,
            shell: true,
            // pnpm 11 no longer reads this from .npmrc (see ensureSharedNpmrc), and
            // `pnpm install` then fails although everything is installed.
            env: { ...process.env, pnpm_config_dangerously_allow_all_builds: 'true', ...extraEnv }
        });
        proc.stdout.on('data', d => pushLog(d.toString().trimEnd(), 'stdout'));
        proc.stderr.on('data', d => pushLog(d.toString().trimEnd(), 'stderr'));
        proc.on('close', code => {
            if (code !== 0) reject(new Error(`Command failed with exit code ${code}: ${cmd}`));
            else resolve();
        });
    });
}

/**
 * Argv-array runner (no shell) for fixed-structure commands built from
 * values the operator never intended as raw shell input (branch names,
 * generated paths, clone URLs). Unlike execCmd, nothing here can ever be
 * reinterpreted as shell syntax regardless of its contents.
 */
async function runArgv(argv, cwd, pushLog, logLine) {
    return new Promise((resolve, reject) => {
        pushLog(`$ ${logLine || argv.join(' ')}`);
        const proc = spawn(argv[0], argv.slice(1), { cwd, shell: false, env: process.env });
        let stderr = '';
        proc.stdout.on('data', d => pushLog(d.toString().trimEnd(), 'stdout'));
        proc.stderr.on('data', d => {
            stderr += d.toString();
            pushLog(d.toString().trimEnd(), 'stderr');
        });
        proc.on('close', code => {
            if (code !== 0) reject(new Error(`Command failed with exit code ${code}: ${logLine || argv[0]}`));
            else resolve();
        });
        proc.on('error', reject);
    });
}

/**
 * Ensure a shared .npmrc exists that auto-approves dependency build scripts.
 * pnpm v10+ blocks postinstall/build scripts (esbuild, sharp, @tailwindcss/oxide,
 * unrs-resolver, …) unless approved via `pnpm approve-builds`, which silently
 * breaks Next.js / Vite production builds. Writing this setting lets every
 * `pnpm install` — including those inside a user's deploy.sh — build normally.
 * Returns the shared file path so callers can symlink it into the release tree.
 */
function ensureSharedNpmrc(sharedDir, pushLog) {
    const npmrcPath = path.join(sharedDir, '.npmrc');
    const line = 'dangerously-allow-all-builds=true';
    let content = '';
    try {
        if (fs.existsSync(npmrcPath)) content = fs.readFileSync(npmrcPath, 'utf8');
    } catch (e) {}
    if (!/dangerously-allow-all-builds\s*=\s*true/.test(content)) {
        const prefix = content && !content.endsWith('\n') ? '\n' : '';
        fs.writeFileSync(npmrcPath, `${content}${prefix}${line}\n`);
        if (pushLog) pushLog('🔧 Configured pnpm to auto-approve dependency build scripts (shared/.npmrc)');
    }
    return npmrcPath;
}

/**
 * Link the shared .npmrc into the release root and (if a subfolder project)
 * the project dir, mirroring how .env is handled. Symlinks are never flagged
 * as untracked/modified by git, so this survives `git pull` inside deploy.sh.
 */
function linkNpmrc(sharedDir, releaseDir, projectDir, pushLog) {
    const sharedNpmrc = ensureSharedNpmrc(sharedDir, pushLog);
    forceSymlink(sharedNpmrc, path.join(releaseDir, '.npmrc'), pushLog);
    if (projectDir && projectDir !== releaseDir) {
        if (!fs.existsSync(projectDir)) fs.mkdirSync(projectDir, { recursive: true });
        forceSymlink(sharedNpmrc, path.join(projectDir, '.npmrc'), pushLog);
    }
}

/**
 * Atomic symlink swap: create the new link at a temp path, then rename()
 * over the target. rename() is atomic on the same filesystem, so there is
 * never a moment where linkPath doesn't exist — the previous
 * unlink-then-symlink approach had exactly that window, and if the
 * symlinkSync call failed (or the process died) after the unlink, the site
 * was left completely broken (no "current" at all) with no automatic
 * recovery. Most critical for the `current` release switch (Step 7 below),
 * but applied uniformly since .env/.npmrc symlinks benefit the same way.
 */
function forceSymlink(target, linkPath, pushLog) {
    if (pushLog) pushLog(`🔗 Creating symlink: ${linkPath} -> ${target}`);
    const tempLinkPath = `${linkPath}.tmp-${process.pid}-${Date.now()}`;
    try {
        fs.rmSync(tempLinkPath, { recursive: true, force: true });
        fs.symlinkSync(target, tempLinkPath);
        fs.renameSync(tempLinkPath, linkPath);
    } catch (err) {
        try { fs.rmSync(tempLinkPath, { recursive: true, force: true }); } catch {}
        throw new Error(`Failed to create symlink at ${linkPath}: ${err.message}`);
    }
}

/**
 * Embed a GitHub token into an HTTPS clone URL so git can authenticate
 * without a TTY prompt. Only modifies github.com HTTPS URLs.
 * Example: https://github.com/user/repo → https://<token>@github.com/user/repo
 */
function buildCloneUrl(repoUrl, githubToken) {
    if (!githubToken) return repoUrl;
    try {
        const url = new URL(repoUrl);
        if (url.hostname === 'github.com' && url.protocol === 'https:') {
            url.username = githubToken;
            url.password = '';
            return url.toString();
        }
    } catch (e) {
        // Not a valid URL (e.g. SSH), return as-is
    }
    return repoUrl;
}

async function execDeploy(task, socket) {
    const { deploy_id, site_id, payload } = task;
    const {
        site_name, repo_url, branch, framework,
        build_cmd, start_cmd, port, release_id, keep_releases, env, base_path,
        startArgs, pm2Restart = true, pm2Instances = '1'
    } = payload;

    const sourceType = payload.source_type || 'GIT';
    const isGit = sourceType === 'GIT';
    const isStatic = !!payload.static_site || framework === 'STATIC';
    const isDocker = framework === 'DOCKER';
    // Python (FastAPI/Django/Flask/…), Go and Rust: installed/built by
    // runtimes.js inside the release, then run under PM2 like Node apps.
    const runtime = runtimes.runtimeOf(framework);
    const phpVersion = payload.php_version;
    
    // Track duration and logs
    const startTime = Date.now();
    const deploymentLogs = [];
    const pushLog = (msg, stream = 'stdout') => {
        deploymentLogs.push(`[${stream}] ${msg}`);
        log(socket, deploy_id, site_id, msg, stream);
    };

    pushLog(`👤 Running as user: ${require('os').userInfo().username}`);
    pushLog(`📂 Working directory: ${process.cwd()}`);

    const siteRoot = base_path || path.join(SITES_ROOT, site_name);
    const releasesDir = path.join(siteRoot, 'releases');
    const sharedDir = path.join(siteRoot, 'shared');
    const releaseDir = path.join(releasesDir, release_id);
    const currentLink = path.join(siteRoot, 'current');

    // STATIC sites: no install/build unless a build command is configured
    // (static site generators), and install only when there is a package.json.
    const runStaticBuild = async () => {
        const projectDir = payload.root_folder ? path.join(releaseDir, payload.root_folder) : releaseDir;
        const hasPackageJson = fs.existsSync(path.join(projectDir, 'package.json'));
        const plan = planBuildSteps({ isStatic: true, isDocker: false, buildCmd: build_cmd, hasPackageJson });
        pushLog(plan.note);
        if (plan.install) {
            linkNpmrc(sharedDir, releaseDir, projectDir, pushLog);
            await installDependencies({
                sharedDir, projectDir, framework, pushLog,
                socket, deployId: deploy_id, siteId: site_id,
            });
        }
        if (plan.buildCmd) {
            pushLog(`🔨 Building (${plan.buildCmd})...`);
            await execCmd(plan.buildCmd, projectDir, pushLog, socket, deploy_id, site_id);
        }
    };

    const prepareNativeRuntime = (projectDir) => {
        pushLog(`🧰 ${framework} site — preparing the ${runtime} runtime...`);
        return runtimes.prepareRuntime({
            framework,
            projectDir,
            sharedDir,
            buildCmd: build_cmd,
            startCmd: start_cmd,
            instances: pm2Instances,
            pushLog,
        });
    };

    // LARAVEL: storage/ lives in shared/ so uploads, logs and sessions outlive
    // the release. Linked before any install, build or artisan step writes to it.
    const shareLaravelStorage = (projectDir) => {
        if (framework !== 'LARAVEL') return;
        const liveProjectDir = fs.existsSync(currentLink)
            ? (payload.root_folder ? path.join(currentLink, payload.root_folder) : currentLink)
            : null;
        linkSharedStorage({ sharedDir, projectDir, liveProjectDir, pushLog, symlink: forceSymlink });
    };

    try {
        // Validate once up front — these three values flow into shell
        // commands, file paths, nginx config filenames, and PM2 process
        // names throughout the rest of this function and pm2-manager.js.
        assertSafeName(site_name, 'site_name');
        assertSafeName(release_id, 'release_id');
        if (branch) assertSafeBranch(branch);
        if (payload.branch) assertSafeBranch(payload.branch);

        // Step 1: Ensure directories exist
        pushLog('📁 Preparing release directory...');
        fs.mkdirSync(releaseDir, { recursive: true });
        fs.mkdirSync(path.join(sharedDir, 'logs'), { recursive: true });

        // Git sources check out of a shared per-site clone (shared/repo)
        // instead of physically copying the previous release. The old approach
        // (`cp -a <previous>/. <new>/`) duplicated .git and node_modules into
        // every release, so a site cost keep_releases copies of both — the
        // dominant source of disk use under /var/www. It also meant the
        // non-script git path below cloned into an already-populated
        // directory, which git refuses outright.
        let repoCache = null;
        let baseCommit = null;
        const gitBranch = payload.branch || branch;
        // A RESTORE task rebuilds a release whose files were pruned: same
        // release id, same commit, rebuilt from the shared stores. It differs
        // from a deploy only in *which* commit it checks out, so it reuses
        // this whole function rather than duplicating the install/build/nginx/
        // process-management flow.
        const restoreCommit = payload.restore_commit || null;
        if (restoreCommit) {
            pushLog(`♻️  Restoring release ${release_id} from commit ${String(restoreCommit).slice(0, 8)}...`);
        }
        if (isGit && repo_url) {
            const cloneUrl = buildCloneUrl(repo_url, payload.github_token);
            repoCache = await releaseStore.ensureRepoCache({
                sharedDir,
                cloneUrl,
                cleanUrl: repo_url,
                displayUrl: redactUrl(repo_url),
                pushLog,
            });
            baseCommit = await releaseStore.resolveCommit({
                cacheDir: repoCache,
                ref: restoreCommit || gitBranch,
                pushLog,
            });
            await releaseStore.materializeRelease({
                cacheDir: repoCache,
                releaseDir,
                releaseId: release_id,
                branch: gitBranch,
                commit: baseCommit,
                pushLog,
            });
        }

        // Step 2: Write .env to shared (only provision it if it doesn't exist)
        const dotEnvPath = path.join(sharedDir, '.env');
        if (!fs.existsSync(dotEnvPath)) {
            const envContent = Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
            fs.writeFileSync(dotEnvPath, envContent, { mode: 0o600 });
        }

        if (sourceType === 'UPLOAD' || sourceType === 'SERVER_PATH') {
            // Non-git source: bring the files in, then (unless static) install/build.
            if (payload.restore_archive) {
                // The original upload/source path is long gone; the archive
                // written when this release was pruned is the only copy.
                await releaseStore.restoreFromArchive({
                    archivePath: payload.restore_archive,
                    releaseDir,
                    pushLog,
                });
            } else if (sourceType === 'UPLOAD') {
                await acquireFromUpload(payload, releaseDir, pushLog);
            } else {
                await acquireFromServerPath(payload, releaseDir, pushLog);
            }

            const projectDir = payload.root_folder
                ? path.join(releaseDir, payload.root_folder)
                : releaseDir;

            forceSymlink(path.join(sharedDir, '.env'), path.join(releaseDir, '.env'), pushLog);
            if (payload.root_folder && payload.root_folder !== '.') {
                if (!fs.existsSync(projectDir)) fs.mkdirSync(projectDir, { recursive: true });
                forceSymlink(path.join(sharedDir, '.env'), path.join(projectDir, '.env'), pushLog);
            }

            shareLaravelStorage(projectDir);

            if (isStatic) {
                await runStaticBuild();
            } else if (isDocker) {
                pushLog('🐳 Docker site — install/build happens inside the image.');
            } else if (runtime) {
                await prepareNativeRuntime(projectDir);
            } else {
                linkNpmrc(sharedDir, releaseDir, projectDir, pushLog);
                const pkgManager = await installDependencies({
                    sharedDir, projectDir, framework, pushLog,
                    socket, deployId: deploy_id, siteId: site_id,
                });
                // MCP sites have no build command of their own: a TypeScript
                // server still has to be compiled before it can start.
                const build = build_cmd || (framework === 'MCP_SERVER' ? defaultBuildCmd(framework, pkgManager) : null);
                if (build) {
                    pushLog(`🔨 Building (${build})...`);
                    await execCmd(build, projectDir, pushLog, socket, deploy_id, site_id);
                }
            }
        } else if (payload.deploy_script) {
            pushLog('🏃 Executing custom deploy script...');

            // The release tree is already a worktree of shared/repo at this
            // point (see Step 1), checked out on a branch tracking
            // origin/<branch> so a script's own `git pull` still works.
            if (isGit && !repo_url) {
                pushLog('ℹ️  No repository configured — the deploy script runs against an empty release directory.');
            }

            // Always link shared .env to the release root and project root (if subfolder used)
            // This ensures environment variables are available during BOTH build and runtime.
            const projectDir = payload.root_folder ? path.join(releaseDir, payload.root_folder) : releaseDir;
            
            // Link to release root
            forceSymlink(path.join(sharedDir, '.env'), path.join(releaseDir, '.env'), pushLog);
            
            // If project is in a subfolder, link it there too
            if (payload.root_folder && payload.root_folder !== '.') {
                if (!fs.existsSync(projectDir)) fs.mkdirSync(projectDir, { recursive: true });
                forceSymlink(path.join(sharedDir, '.env'), path.join(projectDir, '.env'), pushLog);
            }

            // Ensure pnpm auto-approves build scripts for `pnpm install` inside deploy.sh
            linkNpmrc(sharedDir, releaseDir, projectDir, pushLog);
            shareLaravelStorage(projectDir);

            // Runtime sites install/build first, so the script can run
            // follow-up steps against a ready app (migrations, collectstatic,
            // …) with the venv / toolchains on PATH.
            if (runtime) {
                await prepareNativeRuntime(projectDir);
            }

            const isWindows = process.platform === 'win32';
            const shellCmd = isWindows ? 'cmd /c deploy.bat' : RUN_DEPLOY_SCRIPT;
            const scriptName = isWindows ? 'deploy.bat' : 'deploy.sh';

            // Write deploy script to shared/ (always update so latest version is used),
            // then symlink into the release dir — just like .env.
            // A symlink is never flagged as an untracked file by git.
            const sharedScriptPath = path.join(sharedDir, scriptName);
            fs.writeFileSync(sharedScriptPath, isWindows ? payload.deploy_script : prepareDeployScript(payload.deploy_script, { rebuild: !!restoreCommit }), { mode: 0o755 });
            pushLog(`📜 Deploy script written to shared: ${sharedScriptPath}`);
            forceSymlink(sharedScriptPath, path.join(releaseDir, scriptName), pushLog);
            pushLog(`🔗 Symlinked ${scriptName} into release dir`);

            
            const deployEnv = {
                // Venv active / toolchains on PATH for runtime sites, so an
                // existing script's `pip install` lands in .venv instead of
                // the system Python.
                ...(runtime ? runtimes.buildEnv({ runtime, projectDir, sharedDir }) : {}),
                PROPLAY_RELEASE_ID: release_id,
                PROPLAY_RELEASE_DIR: releaseDir,
                PROPLAY_PROJECT_DIR: projectDir, // Added project dir for completeness
                PROPLAY_SITE_ROOT: siteRoot,
                PROPLAY_SHARED_DIR: sharedDir,
                PROPLAY_CURRENT_LINK: currentLink,
                PROPLAY_SITE_NAME: site_name,
                PROPLAY_DOMAIN: payload.domain || site_name,
            };

            try {
                await execCmd(shellCmd, releaseDir, pushLog, socket, deploy_id, site_id, deployEnv);
            } catch (err) {
                pushLog('ℹ️  The script stops at the first command that fails. If a command may fail, put "|| true" after it.');
                throw new Error(`A command in the deploy script failed, so this release did not go live. ${err.message}`);
            }
            if (restoreCommit && repoCache) assertStillAt(releaseDir, baseCommit);
        } else {
            // Step 3: source tree — already checked out from shared/repo in Step 1.
            pushLog(`📌 Deploying ${redactUrl(repo_url)} @ ${gitBranch} (${(baseCommit || '').slice(0, 8)})`);

            const projectDir = payload.root_folder ? path.join(releaseDir, payload.root_folder) : releaseDir;
            if (payload.root_folder) {
                pushLog(`📂 Project directory set to subfolder: ${payload.root_folder}`);
                if (!fs.existsSync(projectDir)) {
                    throw new Error(`Root folder "${payload.root_folder}" not found in repository`);
                }
            }

            // Always link shared .env to the release root and project root
            // Done BEFORE install/build so variables are available during build time.
            forceSymlink(path.join(sharedDir, '.env'), path.join(releaseDir, '.env'), pushLog);
            if (payload.root_folder && payload.root_folder !== '.') {
                forceSymlink(path.join(sharedDir, '.env'), path.join(projectDir, '.env'), pushLog);
            }

            // Ensure pnpm auto-approves dependency build scripts before install
            linkNpmrc(sharedDir, releaseDir, projectDir, pushLog);
            shareLaravelStorage(projectDir);

            if (isStatic) {
                // Nginx serves the checkout as-is; an HTML-only repo has
                // nothing to install and `npm install` would fail on it.
                await runStaticBuild();
            } else if (runtime) {
                await prepareNativeRuntime(projectDir);
            } else {
                // Docker sites install/build inside the image (the release dir
                // is only the build context); everything else installs, then
                // runs build_cmd or the framework's default build.
                const plan = planBuildSteps({ isStatic: false, isDocker, buildCmd: build_cmd });
                if (plan.note) pushLog(plan.note);

                let pkgManager = null;
                if (plan.install) {
                    // Step 4: Intelligent Install (shared dependency cache aware)
                    pkgManager = await installDependencies({
                        sharedDir, projectDir, framework, pushLog,
                        socket, deployId: deploy_id, siteId: site_id,
                    });
                }

                // Step 5: Build
                const effectiveBuild = plan.buildCmd
                    || (plan.useDefaultBuild ? defaultBuildCmd(framework, pkgManager) : null);
                if (effectiveBuild) {
                    pushLog(`🔨 Building (${effectiveBuild})...`);
                    await execCmd(effectiveBuild, projectDir, pushLog, socket, deploy_id, site_id);
                }
            }
        }

        // --- Unified Finalization Flow ---
        const projectDirForFinal = payload.root_folder ? path.join(releaseDir, payload.root_folder) : releaseDir;

        // php-fpm runs as the web group, not the agent user: Laravel must be able
        // to write its caches, sessions and logs, or every request is a 500.
        // Done before the switch so a failure leaves the previous release live.
        if (framework === 'LARAVEL') {
            const group = await makeWebWritable(projectDirForFinal, ['storage', 'bootstrap/cache'], pushLog);
            if (group) pushLog(`🔐 storage and bootstrap/cache are writable by ${group}.`);
        }

        // Step 7: Atomic switch of `current` symlink
        pushLog('🔄 Switching current symlink...');
        forceSymlink(releaseDir, currentLink, pushLog);

        const activeProjectDir = payload.root_folder ? path.join(currentLink, payload.root_folder) : currentLink;

        // Step 8: Generate and reload Nginx config (only if it doesn't exist)
        pushLog('🌐 Checking Nginx configuration...');
        const finalNginxPath = path.join(NGINX_CONF_DIR, `${site_name}.conf`);

        // MCP sites: the bearer-auth snippet is rewritten on every deploy so
        // it always matches the panel, even when the vhost itself is kept.
        let mcpAuthPath;
        if (framework === 'MCP_SERVER') {
            const { prepareMcpAuth } = require('./mcp');
            mcpAuthPath = (await prepareMcpAuth(site_name, payload.mcp_auth || null)).path;
            const mode = payload.mcp_auth ? payload.mcp_auth.mode : 'locked';
            pushLog(`🔐 MCP endpoint auth: ${mode === 'bearer' ? 'bearer token' : mode}.`);
        }

        // A vhost is normally kept, but not across a switch to or from
        // MCP_SERVER: one would leave the endpoint open, the other would keep
        // asking a normal site's visitors for a token.
        const currentVhost = fs.existsSync(finalNginxPath) ? fs.readFileSync(finalNginxPath, 'utf8') : null;
        const replaceVhost = currentVhost !== null && (mcpAuthPath
            ? !currentVhost.includes(`include ${mcpAuthPath};`)
            : currentVhost.includes('.mcp-auth;'));
        if (replaceVhost) pushLog('🔐 The vhost does not match the MCP auth settings; regenerating it.');

        if (currentVhost !== null && !replaceVhost) {
            pushLog(`⏩ Nginx configuration already exists at ${finalNginxPath}. Skipping overwrite.`);
            if (mcpAuthPath) {
                await runArgv(['sudo', 'nginx', '-t'], releaseDir, pushLog);
                await runArgv(['sudo', 'systemctl', 'reload', 'nginx'], releaseDir, pushLog);
            }
        } else {
            pushLog('✨ Generating new Nginx configuration...');
            const nginxConfig = generateNginxConfig({
                site_name,
                framework,
                port,
                domain: payload.domain || site_name,
                base_path: siteRoot,
                root_folder: payload.root_folder,
                // A deploy task has no SSL flag or redirects, so a replaced
                // vhost takes them from the one it replaces.
                ...(replaceVhost ? carryOverVhost(currentVhost) : { ssl_enabled: payload.ssl_enabled }),
                php_version: phpVersion,
                mcp_auth_path: mcpAuthPath
            });
            const tempNginxPath = path.join(releaseDir, `${site_name}.conf`);
            fs.writeFileSync(tempNginxPath, nginxConfig);

            await runArgv(['sudo', 'mv', tempNginxPath, finalNginxPath], releaseDir, pushLog);
            await runArgv(['sudo', 'nginx', '-t'], releaseDir, pushLog);
            await runArgv(['sudo', 'systemctl', 'reload', 'nginx'], releaseDir, pushLog);
        }

        // Step 9: Process Management
        pushLog('⚙️  Managing site process...');
        if (isDocker) {
            const { startOrRestartContainer } = require('./docker-manager');
            await startOrRestartContainer({
                site_id,
                site_name,
                port,
                docker_file: payload.docker_file,
                project_dir: activeProjectDir
            }, pushLog);
        } else if (framework === 'LARAVEL') {
            pushLog('⏩ Laravel is served by php-fpm from current/public — no PM2 process needed.');
        } else if (isStatic) {
            pushLog('⏩ Static site is served directly by Nginx — no PM2 process needed.');
        } else if (framework === 'REACT_SPA') {
            pushLog('⏩ REACT_SPA is a static build served by Nginx from current/dist — no PM2 process needed.');
        } else if (!pm2Restart) {
            pushLog('⏩ Skipping PM2 restart as per settings.');
        } else {
            const { startOrRestartPM2 } = require('./pm2-manager');
            await startOrRestartPM2({
                site_id,
                site_name,
                framework,
                port,
                start_cmd: start_cmd,
                start_args: startArgs,
                pm2_instances: pm2Instances,
                project_dir: activeProjectDir,
                mcp_runtime: payload.mcp_runtime,
                mcp_entry: payload.mcp_entry
            }, pushLog);
            if (runtime || framework === 'MCP_SERVER') {
                // The usual reason a new runtime site answers 502: the app
                // binds a hard-coded port instead of $PORT. Say so here
                // rather than leaving it to be discovered in the browser.
                pushLog(`⏳ Waiting for the app to listen on 127.0.0.1:${port}...`);
                if (await runtimes.waitForPort(port, 20000)) {
                    pushLog(`✅ App is listening on port ${port}.`);
                } else {
                    pushLog(`⚠️  Nothing is listening on 127.0.0.1:${port} after 20s. Make sure the app binds to $PORT (${port}); check the PM2 logs for errors.`, 'stderr');
                }
            }
        }

        // Step 10: Prune old releases (never the one "current" now points to).
        // Only the newest `keep_releases` keep their files; older deployments
        // stay in history and are rebuilt from shared/repo on demand, so the
        // default is deliberately small.
        const prunable = selectPrunableReleases(releasesDir, keep_releases || 3, release_id);
        const prunedReleases = [];
        for (const rel of prunable) {
            // A git release can always be rebuilt from shared/repo, so its
            // files are pure cache. An upload/server-path release cannot —
            // archiving the source tree (minus reinstallable dependencies) is
            // the only thing that keeps it restorable at all.
            const archivePath = isGit
                ? null
                : await releaseStore.archiveRelease({ sharedDir, releasesDir, releaseId: rel, pushLog });
            try {
                fs.rmSync(path.join(releasesDir, rel), { recursive: true, force: true });
                pushLog(`🗑️  Pruned old release: ${rel}`);
                prunedReleases.push({ releaseId: rel, archivePath });
            } catch (e) {
                pushLog(`⚠️  Could not prune ${rel}: ${e.message}`, 'stderr');
            }
        }
        // The git worktree records and dependency caches those releases owned
        // outlive the directories themselves unless explicitly released.
        await releaseStore.releaseWorktreeMetadata({
            sharedDir,
            releaseIds: prunedReleases.map((r) => r.releaseId),
        });
        releaseStore.pruneDepCaches({ sharedDir, releasesDir, pushLog });
        if (prunedReleases.length) {
            // Tells the control plane these deployments no longer have files
            // on disk, so it can offer "restore" instead of "rollback" for
            // them rather than dispatching a rollback that cannot work.
            socket.emit('deploy:pruned', {
                siteId: site_id,
                deployId: deploy_id,
                releases: prunedReleases,
            });
        }

        // Get commit metadata if available
        let commitSha = baseCommit, commitAuthor = null, commitMessage = null;
        try {
            const gitOutput = execSync('git log -1 --pretty=format:\'%H|%an|%s\' 2>/dev/null', { cwd: projectDirForFinal }).toString().trim();
            const parts = gitOutput.split('|');
            if (parts.length >= 3) {
                commitSha = parts[0];
                commitAuthor = parts[1];
                commitMessage = parts.slice(2).join('|');
            } else {
                commitSha = execSync('git rev-parse HEAD 2>/dev/null', { cwd: projectDirForFinal }).toString().trim();
            }
        } catch(e) {
            // Ignore git errors if directory isn't a repo
        }

        // Report success
        pushLog('✅ Deployment successful!');
        socket.emit('deploy:status', { siteId: site_id, status: 'SUCCESS', deployId: deploy_id, duration: Math.round((Date.now() - startTime) / 1000), logs: deploymentLogs.join('\n'), commitSha, commitAuthor, commitMessage });
    } catch (err) {
        pushLog(`❌ Deploy failed: ${err.message}`, 'stderr');
        
        // Attempt to extract commit data even on failure
        let commitSha = null, commitAuthor = null, commitMessage = null;
        try {
            const gitOutput = execSync('git log -1 --pretty=format:\'%H|%an|%s\' 2>/dev/null', { cwd: fs.existsSync(releaseDir) ? releaseDir : siteRoot }).toString().trim();
            const parts = gitOutput.split('|');
            if (parts.length >= 3) {
                commitSha = parts[0];
                commitAuthor = parts[1];
                commitMessage = parts.slice(2).join('|');
            }
        } catch(e) {}

        socket.emit('deploy:status', { siteId: site_id, status: 'FAILED', deployId: deploy_id, duration: Math.round((Date.now() - startTime) / 1000), logs: deploymentLogs.join('\n'), failedStep: String(err.message).slice(0, 250), commitSha, commitAuthor, commitMessage });
    }
}

/**
 * Install dependencies, reusing a shared node_modules when another release
 * already installed this exact lockfile (see release-store.js). On a hit the
 * install is skipped entirely; on a miss it runs normally and the result is
 * promoted into the cache for the next release to borrow.
 */
async function installDependencies({ sharedDir, projectDir, framework, pushLog, socket, deployId, siteId }) {
    const { cmd, type } = getInstallCmd(projectDir, framework);
    // Only node_modules is shared: composer/pip install into vendor/.venv and
    // are not keyed by a lockfile this cache understands.
    const cacheable = ['pnpm', 'yarn', 'npm'].includes(type);
    const key = cacheable ? releaseStore.depCacheKey({ projectDir, pkgManager: type }) : null;

    if (key && releaseStore.linkDepCache({ sharedDir, projectDir, key, pushLog })) {
        return type;
    }

    pushLog(`📦 Installing dependencies (${cmd})...`);
    await execCmd(cmd, projectDir, pushLog, socket, deployId, siteId);
    if (key) releaseStore.promoteDepCache({ sharedDir, projectDir, key, pushLog });
    return type;
}

function getInstallCmd(releaseDir, framework) {
    const pnpmExists = hasCommand('pnpm');
    const yarnExists = hasCommand('yarn');

    // Laravel apps very often ship a package.json for their asset pipeline too,
    // so composer only wins when the site is declared LARAVEL. Any JS install
    // such an app needs is then driven by its explicit build_cmd.
    if (framework === 'LARAVEL' && fs.existsSync(path.join(releaseDir, 'composer.json'))) {
        return { cmd: 'composer install --no-interaction --no-dev --optimize-autoloader --prefer-dist', type: 'composer' };
    }
    if (fs.existsSync(path.join(releaseDir, 'requirements.txt'))) {
        return { cmd: require('./mcp').pipInstallCmd(), type: 'pip' };
    }
    // A pyproject.toml project (uv init, FastMCP's default layout). Without
    // this it fell through to `npm install`, which can't install Python.
    if (fs.existsSync(path.join(releaseDir, 'pyproject.toml'))) {
        const { uvSyncCmd } = require('./mcp');
        return { cmd: uvSyncCmd(fs.existsSync(path.join(releaseDir, 'uv.lock'))), type: 'uv' };
    }
    if (fs.existsSync(path.join(releaseDir, 'pnpm-lock.yaml')) && pnpmExists) {
        return { cmd: 'pnpm install --frozen-lockfile', type: 'pnpm' };
    }
    if (fs.existsSync(path.join(releaseDir, 'yarn.lock')) && yarnExists) {
        return { cmd: 'yarn install --frozen-lockfile', type: 'yarn' };
    }
    if (fs.existsSync(path.join(releaseDir, 'package-lock.json'))) {
        return { cmd: 'npm ci', type: 'npm' };
    }

    // Fallback logic
    if (pnpmExists) return { cmd: 'pnpm install', type: 'pnpm' };
    return { cmd: 'npm install', type: 'npm' };
}

/**
 * The release ids that should lose their files, oldest first.
 *
 * The release `current` now points to is excluded outright: a lexicographic
 * sort doesn't guarantee it is among the newest (a retried or restored release
 * carries an older id), so without this a prune could delete the files out
 * from under the live site.
 */
function selectPrunableReleases(releasesDir, keep, activeReleaseId) {
    try {
        const releases = fs
            .readdirSync(releasesDir)
            .filter((r) => r !== activeReleaseId)
            .filter((r) => {
                try { return fs.statSync(path.join(releasesDir, r)).isDirectory(); } catch { return false; }
            })
            .sort();
        return releases.slice(0, Math.max(0, releases.length - keep));
    } catch (e) {
        return [];
    }
}

module.exports = { execDeploy };
