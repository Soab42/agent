'use strict';

const { execSync, execFile, spawn } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const path = require('path');
const { generateNginxConfig } = require('./nginx');
const { acquireFromUpload, acquireFromServerPath } = require('./artifact');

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
            env: { ...process.env, ...extraEnv }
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

        // If previous releases exist, copy the contents of the latest one
        // This ensures the custom script starts with the previous state (git, node_modules, etc.).
        // Only for git sources — uploads/server-path deploys always start from a
        // clean tree (the artifact/folder IS the full source).
        const previousReleases = fs.readdirSync(releasesDir)
            .filter(f => fs.statSync(path.join(releasesDir, f)).isDirectory() && f !== release_id)
            .sort()
            .reverse();

        if (isGit && previousReleases.length > 0) {
            const lastReleaseDir = path.join(releasesDir, previousReleases[0]);
            pushLog(`📦 Restoring state from previous release: ${previousReleases[0]}...`);
            try {
                // Using cp -a to preserve permissions, symlinks, and hidden files (.)
                await execFileAsync('cp', ['-a', `${lastReleaseDir}/.`, `${releaseDir}/`]);
                pushLog('✅ State restored.');
            } catch (e) {
                pushLog(`⚠️ Could not restore state: ${e.message}`, 'stderr');
            }
        }

        // Step 2: Write .env to shared (only provision it if it doesn't exist)
        const dotEnvPath = path.join(sharedDir, '.env');
        if (!fs.existsSync(dotEnvPath)) {
            const envContent = Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
            fs.writeFileSync(dotEnvPath, envContent, { mode: 0o600 });
        }

        if (sourceType === 'UPLOAD' || sourceType === 'SERVER_PATH') {
            // Non-git source: bring the files in, then (unless static) install/build.
            if (sourceType === 'UPLOAD') {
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

            if (isStatic) {
                pushLog('🌐 Static site — skipping install/build.');
            } else {
                linkNpmrc(sharedDir, releaseDir, projectDir, pushLog);
                const { cmd: installCmd } = getInstallCmd(projectDir);
                pushLog(`📦 Installing dependencies (${installCmd})...`);
                await execCmd(installCmd, projectDir, pushLog, socket, deploy_id, site_id);
                if (build_cmd) {
                    pushLog(`🔨 Building (${build_cmd})...`);
                    await execCmd(build_cmd, projectDir, pushLog, socket, deploy_id, site_id);
                }
            }
        } else if (payload.deploy_script) {
            pushLog('🏃 Executing custom deploy script...');

            // If the folder is empty (e.g. first deploy or copy failed), clone the repo
            const isEmpty = fs.readdirSync(releaseDir).length === 0;
            if (isEmpty && payload.repo_url) {
                pushLog(`🔗 Directory is empty. Initializing repository: ${payload.repo_url} (${payload.branch})...`);
                if (!fs.existsSync(siteRoot)) fs.mkdirSync(siteRoot, { recursive: true });
                const cloneUrl = buildCloneUrl(payload.repo_url, payload.github_token);
                await runArgv(
                    ['git', 'clone', '--depth=1', '--branch', payload.branch, cloneUrl, '.'],
                    releaseDir,
                    pushLog,
                    `git clone --depth=1 --branch ${payload.branch} ${redactUrl(cloneUrl)} .`,
                );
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

            const shellCmd = process.platform === 'win32' ? 'cmd /c deploy.bat' : 'bash deploy.sh';
            const scriptName = process.platform === 'win32' ? 'deploy.bat' : 'deploy.sh';

            // Write deploy script to shared/ (always update so latest version is used),
            // then symlink into the release dir — just like .env.
            // A symlink is never flagged as an untracked file by git.
            const sharedScriptPath = path.join(sharedDir, scriptName);
            fs.writeFileSync(sharedScriptPath, payload.deploy_script, { mode: 0o755 });
            pushLog(`📜 Deploy script written to shared: ${sharedScriptPath}`);
            forceSymlink(sharedScriptPath, path.join(releaseDir, scriptName), pushLog);
            pushLog(`🔗 Symlinked ${scriptName} into release dir`);

            
            const deployEnv = {
                PROPLAY_RELEASE_ID: release_id,
                PROPLAY_RELEASE_DIR: releaseDir,
                PROPLAY_PROJECT_DIR: projectDir, // Added project dir for completeness
                PROPLAY_SITE_ROOT: siteRoot,
                PROPLAY_SHARED_DIR: sharedDir,
                PROPLAY_CURRENT_LINK: currentLink,
                PROPLAY_SITE_NAME: site_name,
                PROPLAY_DOMAIN: payload.domain || site_name,
            };

            await execCmd(shellCmd, releaseDir, pushLog, socket, deploy_id, site_id, deployEnv);
        } else {
            // Step 3: Git clone
            pushLog(`🔗 Cloning ${repo_url} (${branch})...`);
            const cloneUrl = buildCloneUrl(repo_url, payload.github_token);
            await runArgv(
                ['git', 'clone', '--depth=1', '--branch', branch, cloneUrl, '.'],
                releaseDir,
                pushLog,
                `git clone --depth=1 --branch ${branch} ${redactUrl(cloneUrl)} .`,
            );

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

            // Step 4: Intelligent Install
            const { cmd: installCmd, type: pkgManager } = getInstallCmd(projectDir);
            pushLog(`📦 Installing dependencies (${installCmd})...`);
            await execCmd(installCmd, projectDir, pushLog, socket, deploy_id, site_id);

            // Step 5: Build
            const defaultBuildCmd = ['NEXTJS', 'NESTJS', 'REACT_SPA'].includes(framework)
                ? (pkgManager === 'pnpm' ? 'pnpm build' : 'npm run build')
                : null;
            let effectiveBuild = build_cmd || defaultBuildCmd;

            if (effectiveBuild) {
                pushLog(`🔨 Building (${effectiveBuild})...`);
                await execCmd(effectiveBuild, projectDir, pushLog, socket, deploy_id, site_id);
            }
        }

        // --- Unified Finalization Flow ---
        const projectDirForFinal = payload.root_folder ? path.join(releaseDir, payload.root_folder) : releaseDir;

        // Step 7: Atomic switch of `current` symlink
        pushLog('🔄 Switching current symlink...');
        forceSymlink(releaseDir, currentLink, pushLog);

        const activeProjectDir = payload.root_folder ? path.join(currentLink, payload.root_folder) : currentLink;

        // Step 8: Generate and reload Nginx config (only if it doesn't exist)
        pushLog('🌐 Checking Nginx configuration...');
        const finalNginxPath = path.join(NGINX_CONF_DIR, `${site_name}.conf`);
        if (fs.existsSync(finalNginxPath)) {
            pushLog(`⏩ Nginx configuration already exists at ${finalNginxPath}. Skipping overwrite.`);
        } else {
            pushLog('✨ Generating new Nginx configuration...');
            const nginxConfig = generateNginxConfig({
                site_name,
                framework,
                port,
                domain: payload.domain || site_name,
                base_path: siteRoot,
                root_folder: payload.root_folder,
                ssl_enabled: payload.ssl_enabled
            });
            const tempNginxPath = path.join(releaseDir, `${site_name}.conf`);
            fs.writeFileSync(tempNginxPath, nginxConfig);

            await runArgv(['sudo', 'mv', tempNginxPath, finalNginxPath], releaseDir, pushLog);
            await runArgv(['sudo', 'nginx', '-t'], releaseDir, pushLog);
            await runArgv(['sudo', 'systemctl', 'reload', 'nginx'], releaseDir, pushLog);
        }

        // Step 9: PM2 Process Management
        pushLog('⚙️  Managing PM2 process...');
        if (isStatic) {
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
                project_dir: activeProjectDir
            }, pushLog);
        }

        // Step 10: Prune old releases (never the one "current" now points to)
        pruneReleases(releasesDir, keep_releases || 5, pushLog, release_id);

        // Get commit metadata if available
        let commitSha = null, commitAuthor = null, commitMessage = null;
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

function getInstallCmd(releaseDir) {
    const pnpmExists = hasCommand('pnpm');
    const yarnExists = hasCommand('yarn');

    if (fs.existsSync(path.join(releaseDir, 'requirements.txt'))) {
        return { cmd: 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt', type: 'pip' };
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

function getDefaultStartCmd(framework, port, pkgManager) {
    switch (framework) {
        case 'NEXTJS': return `node node_modules/next/dist/bin/next start -p ${port}`;
        case 'NESTJS': return `node dist/main.js`;
        case 'EXPRESS': return `node dist/server.js`;
        case 'REACT_SPA': return null; // static, no process needed
        default: return pkgManager === 'pnpm' ? 'pnpm start' : 'npm start';
    }
}


function pruneReleases(releasesDir, keep, pushLog, activeReleaseId) {
    try {
        // Exclude the release "current" now points to from deletion — a
        // lexicographic sort doesn't guarantee it's among the newest (e.g.
        // if a release was retried and re-created), so without this a prune
        // could delete the files out from under the live site.
        const releases = fs
            .readdirSync(releasesDir)
            .filter((r) => r !== activeReleaseId)
            .sort();
        const toDelete = releases.slice(0, Math.max(0, releases.length - keep));
        for (const rel of toDelete) {
            fs.rmSync(path.join(releasesDir, rel), { recursive: true, force: true });
            pushLog(`🗑️  Pruned old release: ${rel}`);
        }
    } catch (e) {
        pushLog(`⚠️  Could not prune releases: ${e.message}`, 'stderr');
    }
}

module.exports = { execDeploy };
