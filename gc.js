'use strict';

/**
 * One-off disk reclamation for a site that was deployed before the shared
 * stores in release-store.js existed.
 *
 * New deploys are already small — they check out of shared/repo and link a
 * shared node_modules. But nothing retroactively shrinks what is already on
 * disk: a site deployed the old way holds keep_releases full copies of .git
 * and node_modules, and those only age out one deploy at a time. This task
 * converts such a site in place:
 *
 *   1. seed shared/repo, so releases have a shared history to belong to
 *   2. prune down to keep_releases directories (archiving what can't be
 *      rebuilt from git)
 *   3. fold each surviving release's private node_modules into shared/deps
 *   4. drop the per-release .git of non-current releases, now redundant
 *
 * Every step is independently skippable, and `dry_run` reports the plan
 * without touching anything.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const releaseStore = require('./release-store');

const execFileAsync = promisify(execFile);
const SITES_ROOT = process.env.SITES_ROOT || '/var/www';
const SAFE_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/** The release `current` resolves to, or null if the symlink is missing/broken. */
function currentReleaseId(siteRoot) {
    try {
        return path.basename(fs.realpathSync(path.join(siteRoot, 'current')));
    } catch {
        return null;
    }
}

/** Directories that could hold a node_modules for this release (root + subfolder). */
function projectDirs(releaseDir, rootFolder) {
    const dirs = [releaseDir];
    if (rootFolder && rootFolder !== '.') {
        const nested = path.join(releaseDir, rootFolder);
        if (fs.existsSync(nested)) dirs.push(nested);
    }
    return dirs;
}

async function handleSiteGc(task, socket) {
    const { task_id, site_id, payload } = task;
    const {
        site_name, base_path, keep_releases = 3, root_folder,
        repo_url, github_token, source_type = 'GIT', dry_run = false,
    } = payload || {};

    const lines = [];
    const pushLog = (msg, stream = 'stdout') => {
        lines.push(msg);
        console.log(`[gc:${stream}] ${msg}`);
        socket.emit('site:gc:log', { taskId: task_id, siteId: site_id, message: msg, stream });
    };

    const finish = (extra) => socket.emit('site:gc:result', {
        taskId: task_id,
        siteId: site_id,
        logs: lines.join('\n'),
        ...extra,
    });

    try {
        if (!site_name || !SAFE_NAME_RE.test(site_name)) {
            throw new Error(`Invalid site_name: ${JSON.stringify(site_name)}`);
        }
        const siteRoot = base_path || path.join(SITES_ROOT, site_name);
        const releasesDir = path.join(siteRoot, 'releases');
        const sharedDir = path.join(siteRoot, 'shared');
        if (!fs.existsSync(releasesDir)) {
            throw new Error(`No releases directory at ${releasesDir}`);
        }
        fs.mkdirSync(sharedDir, { recursive: true });

        const bytesBefore = await releaseStore.diskUsage(siteRoot);
        const active = currentReleaseId(siteRoot);
        const isGit = source_type === 'GIT';
        pushLog(`🧹 GC for ${site_name} (${siteRoot})${dry_run ? ' — dry run' : ''}`);
        pushLog(`📊 Current size: ${formatBytes(bytesBefore)}; live release: ${active || 'unknown'}`);

        // Step 1: shared repo cache
        if (isGit && repo_url && !dry_run) {
            try {
                await releaseStore.ensureRepoCache({
                    sharedDir,
                    cloneUrl: buildAuthedUrl(repo_url, github_token),
                    cleanUrl: repo_url,
                    displayUrl: repo_url,
                    pushLog,
                });
            } catch (e) {
                // Without a repo cache the later steps still reclaim space;
                // only the "rebuild an archived release" path needs it, and
                // the next deploy will try again.
                pushLog(`⚠️  Could not prepare the shared repo cache: ${e.message}`, 'stderr');
            }
        }

        // Step 2: prune to keep_releases, newest first, never the live one
        const all = fs.readdirSync(releasesDir)
            .filter((r) => isDir(path.join(releasesDir, r)))
            .sort();
        const prunable = all.filter((r) => r !== active).slice(0, Math.max(0, all.length - keep_releases));
        const pruned = [];
        for (const rel of prunable) {
            if (dry_run) {
                pushLog(`• would prune release ${rel} (${formatBytes(await releaseStore.diskUsage(path.join(releasesDir, rel)))})`);
                pruned.push({ releaseId: rel, archivePath: null });
                continue;
            }
            let archivePath = null;
            if (!isGit) {
                archivePath = await releaseStore.archiveRelease({ sharedDir, releasesDir, releaseId: rel, pushLog });
            }
            fs.rmSync(path.join(releasesDir, rel), { recursive: true, force: true });
            pushLog(`🗑️  Pruned release ${rel}`);
            pruned.push({ releaseId: rel, archivePath });
        }
        if (!dry_run && pruned.length) {
            await releaseStore.releaseWorktreeMetadata({
                sharedDir,
                releaseIds: pruned.map((p) => p.releaseId),
            });
        }

        // Step 3: fold surviving private node_modules into the shared cache.
        //
        // The live release is deliberately skipped: swapping a directory for a
        // symlink cannot be done atomically, so there is a window with no
        // node_modules at all — harmless for an idle release, but a running
        // app that lazily requires a module during it would throw. The live
        // release is folded in on its next deploy instead.
        let adopted = 0;
        const surviving = fs.readdirSync(releasesDir).filter((r) => isDir(path.join(releasesDir, r)));
        for (const rel of surviving) {
            if (rel === active) {
                pushLog(`⏩ Leaving the live release (${rel}) untouched — its dependencies are shared on the next deploy.`);
                continue;
            }
            for (const dir of projectDirs(path.join(releasesDir, rel), root_folder)) {
                if (dry_run) {
                    const nm = path.join(dir, 'node_modules');
                    if (fs.existsSync(nm) && !fs.lstatSync(nm).isSymbolicLink()) {
                        pushLog(`• would share node_modules from ${rel} (${formatBytes(await releaseStore.diskUsage(nm))})`);
                        adopted++;
                    }
                    continue;
                }
                adopted += releaseStore.adoptDepDir({ sharedDir, projectDir: dir, pushLog });
            }
        }
        if (!dry_run) releaseStore.pruneDepCaches({ sharedDir, releasesDir, pushLog });

        // Step 4: drop redundant per-release .git on releases that are not live
        //
        // Only safe once shared/repo exists: that is what can rebuild any of
        // these commits later. A release that is rolled back to keeps working
        // (the symlink swap doesn't touch git), and the next deploy creates a
        // fresh worktree, so nothing downstream needs this .git.
        let gitDropped = 0;
        const haveCache = fs.existsSync(releaseStore.repoCacheDir(sharedDir));
        for (const rel of surviving) {
            if (rel === active) continue;
            const gitPath = path.join(releasesDir, rel, '.git');
            if (!fs.existsSync(gitPath) || !fs.lstatSync(gitPath).isDirectory()) continue; // a worktree's .git is a file
            if (!haveCache) {
                pushLog(`⏩ Keeping ${rel}/.git — no shared repo cache to rebuild it from.`);
                continue;
            }
            if (dry_run) {
                pushLog(`• would drop ${rel}/.git (${formatBytes(await releaseStore.diskUsage(gitPath))})`);
                gitDropped++;
                continue;
            }
            fs.rmSync(gitPath, { recursive: true, force: true });
            pushLog(`🗑️  Dropped redundant ${rel}/.git`);
            gitDropped++;
        }

        const bytesAfter = dry_run ? bytesBefore : await releaseStore.diskUsage(siteRoot);
        const reclaimed = bytesBefore != null && bytesAfter != null ? bytesBefore - bytesAfter : null;
        pushLog(dry_run
            ? `✅ Dry run complete — nothing was changed.`
            : `✅ GC complete. ${formatBytes(bytesBefore)} → ${formatBytes(bytesAfter)} (reclaimed ${formatBytes(reclaimed)})`);

        finish({
            ok: true,
            dryRun: !!dry_run,
            bytesBefore,
            bytesAfter,
            reclaimed,
            prunedReleases: pruned,
            depsShared: adopted,
            gitDirsDropped: gitDropped,
        });
    } catch (err) {
        pushLog(`❌ GC failed: ${err.message}`, 'stderr');
        finish({ ok: false, error: err.message });
    }
}

function isDir(p) {
    try {
        return fs.statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function buildAuthedUrl(repoUrl, githubToken) {
    if (!githubToken) return repoUrl;
    try {
        const url = new URL(repoUrl);
        if (url.hostname === 'github.com' && url.protocol === 'https:') {
            url.username = githubToken;
            url.password = '';
            return url.toString();
        }
    } catch { /* SSH or otherwise not a URL */ }
    return repoUrl;
}

function formatBytes(bytes) {
    if (bytes == null) return 'unknown';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let i = 0;
    while (Math.abs(value) >= 1024 && i < units.length - 1) {
        value /= 1024;
        i++;
    }
    return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

module.exports = { handleSiteGc };

// Deliberately unused elsewhere, but useful when the task is invoked by hand.
module.exports.formatBytes = formatBytes;
