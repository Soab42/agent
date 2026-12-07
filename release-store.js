'use strict';

/**
 * Shared, per-site storage that releases borrow from instead of copying.
 *
 * Before this module, every git deploy ran `cp -a <previous release>/. <new
 * release>/` so the new release inherited the previous one's `.git` and
 * `node_modules`. With keepReleases full directories per site, that meant N
 * physical copies of both — by far the largest consumer of disk under
 * /var/www. Two shared stores under <siteRoot>/shared replace the copy:
 *
 *   shared/repo        one git clone per site. Releases are `git worktree`
 *                      checkouts of it, so a release tree costs its source
 *                      files only — history is stored once, and any commit
 *                      can be checked out later (the basis for restoring a
 *                      release whose files have been pruned).
 *
 *   shared/deps/<hash> node_modules keyed by the hash of the lockfile that
 *                      produced it. Releases symlink to it, so releases that
 *                      share a lockfile share one physical node_modules —
 *                      and skip `install` entirely. Keying by lockfile (not
 *                      by site) is what keeps rollback correct: a release
 *                      always resolves to deps matching its own lockfile.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

/** Lockfiles that key the dep cache, in the order getInstallCmd() prefers them. */
const LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'];

/** Written into a dep cache dir only after the install that filled it succeeded. */
const COMPLETE_MARKER = '.proplay-complete';

const SAFE_REF_RE = /^[A-Za-z0-9_.\-/]+$/;

function assertSafeRef(value, label) {
    if (!value || typeof value !== 'string' || !SAFE_REF_RE.test(value) || value.includes('..')) {
        throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
    }
    return value;
}

function repoCacheDir(sharedDir) {
    return path.join(sharedDir, 'repo');
}

function depsRoot(sharedDir) {
    return path.join(sharedDir, 'deps');
}

async function git(args, cwd, pushLog, logLine) {
    if (pushLog && logLine) pushLog(`$ ${logLine}`);
    const { stdout, stderr } = await execFileAsync('git', args, {
        cwd,
        maxBuffer: 32 * 1024 * 1024,
        // Never let git block on an interactive credential or host-key prompt:
        // a deploy has no TTY, so a prompt would hang the worker indefinitely.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (stderr && pushLog) pushLog(stderr.trimEnd(), 'stderr');
    return stdout.trim();
}

/**
 * Ensure <siteRoot>/shared/repo exists and has the latest refs.
 *
 * The authenticated URL is passed to `fetch` as an argument rather than
 * stored as the remote URL, so a deploy token never lands in the cache's
 * .git/config (where it would outlive the deploy and be readable by anything
 * that can read the site tree).
 */
async function ensureRepoCache({ sharedDir, cloneUrl, cleanUrl, displayUrl, pushLog }) {
    const cacheDir = repoCacheDir(sharedDir);
    const refspec = '+refs/heads/*:refs/remotes/origin/*';

    if (!fs.existsSync(path.join(cacheDir, 'HEAD')) && !fs.existsSync(path.join(cacheDir, '.git'))) {
        pushLog(`📥 Creating shared repo cache for ${displayUrl}...`);
        fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
        fs.rmSync(cacheDir, { recursive: true, force: true });
        await git(
            ['clone', '--no-checkout', '--origin', 'origin', cloneUrl, cacheDir],
            sharedDir,
            pushLog,
            `git clone --no-checkout ${displayUrl} shared/repo`,
        );
        // Re-point origin at the credential-free URL now that the clone is done.
        await git(['remote', 'set-url', 'origin', cleanUrl], cacheDir, pushLog, 'git remote set-url origin <repo>');
    }

    pushLog('🔄 Updating shared repo cache...');
    await git(
        ['fetch', '--prune', '--tags', cloneUrl, refspec],
        cacheDir,
        pushLog,
        `git fetch --prune --tags ${displayUrl}`,
    );
    return cacheDir;
}

/** Resolve a branch (or raw commit sha) to a commit sha within the cache. */
async function resolveCommit({ cacheDir, ref, pushLog }) {
    assertSafeRef(ref, 'ref');
    for (const candidate of [`refs/remotes/origin/${ref}`, ref]) {
        try {
            return await git(['rev-parse', '--verify', `${candidate}^{commit}`], cacheDir, null, null);
        } catch { /* try the next form */ }
    }
    throw new Error(`Could not resolve "${ref}" in the shared repo cache`);
}

/**
 * Check `ref` out into releaseDir as a git worktree of the shared cache.
 *
 * The worktree is put on a per-release branch tracking origin/<branch> rather
 * than on a detached HEAD, so a user's deploy.sh can still run `git pull` the
 * way it could when the release was a standalone clone.
 */
async function materializeRelease({ cacheDir, releaseDir, releaseId, branch, commit, pushLog }) {
    assertSafeRef(releaseId, 'release_id');
    const localBranch = `proplay/${releaseId}`;

    // A dir left behind by an interrupted deploy would make `worktree add`
    // refuse; clearing it keeps a retry of the same release id working.
    if (fs.existsSync(releaseDir) && fs.readdirSync(releaseDir).length > 0) {
        fs.rmSync(releaseDir, { recursive: true, force: true });
    }
    await git(['worktree', 'prune'], cacheDir, null, null).catch(() => {});
    await git(['branch', '-D', localBranch], cacheDir, null, null).catch(() => {});

    pushLog(`🌳 Checking out ${commit.slice(0, 8)} into the release (shared history)...`);
    await git(
        ['worktree', 'add', '-B', localBranch, releaseDir, commit],
        cacheDir,
        pushLog,
        `git worktree add -B ${localBranch} <release> ${commit.slice(0, 8)}`,
    );

    if (branch) {
        // Best-effort: without an upstream `git pull` in a deploy script has
        // nothing to pull from, but a missing upstream must not fail a deploy
        // for the far more common site that never calls pull.
        await git(
            ['branch', `--set-upstream-to=origin/${branch}`, localBranch],
            cacheDir,
            null,
            null,
        ).catch(() => pushLog(`⚠️  Could not track origin/${branch} — \`git pull\` inside a deploy script may not work.`, 'stderr'));
    }
    return { localBranch };
}

/**
 * Drop the git metadata a pruned release leaves behind.
 *
 * `git worktree prune` only clears the cache's administrative record; the
 * per-release branch created by materializeRelease() would otherwise
 * accumulate one dangling ref per deploy, forever.
 */
async function releaseWorktreeMetadata({ sharedDir, releaseIds }) {
    const cacheDir = repoCacheDir(sharedDir);
    if (!fs.existsSync(cacheDir)) return;
    await git(['worktree', 'prune'], cacheDir, null, null).catch(() => {});
    for (const id of releaseIds) {
        if (!SAFE_REF_RE.test(id || '')) continue;
        await git(['branch', '-D', `proplay/${id}`], cacheDir, null, null).catch(() => {});
    }
}

/**
 * Identity of the dependency set a project asks for: the lockfile that pins
 * it, plus the manager and node major that will interpret it (the same
 * lockfile installed by npm vs pnpm, or under a different node ABI, is not
 * the same tree).
 */
function depCacheKey({ projectDir, pkgManager }) {
    const lockfile = LOCKFILES.find((f) => fs.existsSync(path.join(projectDir, f)));
    if (!lockfile) return null; // no lockfile → no reproducible key, so no cache
    const hash = crypto.createHash('sha256');
    hash.update(`${pkgManager}\0${process.versions.node.split('.')[0]}\0`);
    hash.update(fs.readFileSync(path.join(projectDir, lockfile)));
    return { lockfile, hash: hash.digest('hex').slice(0, 16) };
}

/**
 * If a completed cache exists for this lockfile, point the project's
 * node_modules at it. Returns true when install can be skipped entirely.
 */
function linkDepCache({ sharedDir, projectDir, key, pushLog }) {
    if (!key) return false;
    const cacheDir = path.join(depsRoot(sharedDir), key.hash);
    if (!fs.existsSync(path.join(cacheDir, COMPLETE_MARKER))) return false;

    const link = path.join(projectDir, 'node_modules');
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(cacheDir, link);
    pushLog(`♻️  Reusing cached dependencies for ${key.lockfile} (${key.hash}) — skipping install.`);
    return true;
}

/**
 * Move a freshly installed node_modules into the shared cache and symlink it
 * back. Done only after a successful install, and only via rename, so a
 * half-populated tree can never be published as a cache hit.
 */
function promoteDepCache({ sharedDir, projectDir, key, pushLog }) {
    if (!key) return;
    const installed = path.join(projectDir, 'node_modules');
    let stat;
    try {
        stat = fs.lstatSync(installed);
    } catch {
        return; // nothing installed (e.g. composer/pip project)
    }
    if (stat.isSymbolicLink()) return; // already served by the cache

    const cacheDir = path.join(depsRoot(sharedDir), key.hash);
    try {
        fs.mkdirSync(depsRoot(sharedDir), { recursive: true });
        fs.rmSync(cacheDir, { recursive: true, force: true });
        // rename() is atomic within a filesystem, so the cache dir appears
        // fully formed; the marker is written last, after which readers may
        // trust it.
        fs.renameSync(installed, cacheDir);
        fs.writeFileSync(path.join(cacheDir, COMPLETE_MARKER), `${key.lockfile}\n`);
        fs.symlinkSync(cacheDir, installed);
        pushLog(`📦 Cached dependencies for reuse (${key.lockfile} → deps/${key.hash}).`);
    } catch (e) {
        // The release already has a working node_modules in place; failing to
        // share it costs disk, not correctness.
        pushLog(`⚠️  Could not cache dependencies: ${e.message}`, 'stderr');
    }
}

/**
 * Delete dep caches no surviving release links to. Called after release
 * pruning, since a cache's last referent disappears with the release that
 * pinned that lockfile.
 */
function pruneDepCaches({ sharedDir, releasesDir, pushLog }) {
    const root = depsRoot(sharedDir);
    if (!fs.existsSync(root)) return;

    const live = new Set();
    const walk = (dir, depth) => {
        if (depth > 3) return;
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch { return; }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isSymbolicLink()) {
                if (entry.name !== 'node_modules') continue;
                try { live.add(path.resolve(fs.readlinkSync(full))); } catch {}
            } else if (entry.isDirectory() && entry.name !== 'node_modules') {
                walk(full, depth + 1);
            }
        }
    };
    try {
        for (const rel of fs.readdirSync(releasesDir)) walk(path.join(releasesDir, rel), 0);
    } catch { return; }

    for (const name of fs.readdirSync(root)) {
        const full = path.join(root, name);
        if (live.has(path.resolve(full))) continue;
        try {
            fs.rmSync(full, { recursive: true, force: true });
            if (pushLog) pushLog(`🗑️  Pruned unreferenced dependency cache: deps/${name}`);
        } catch {}
    }
}

/**
 * Archive a release that is about to lose its directory but cannot be rebuilt
 * from git (uploaded artifacts and server-path deploys have no commit to check
 * out). node_modules/vendor/.venv and the built Go/Rust binary (.proplay)
 * are excluded — they are reinstalled/rebuilt on restore, and including them
 * would defeat the point of archiving.
 */
async function archiveRelease({ sharedDir, releasesDir, releaseId, pushLog }) {
    assertSafeRef(releaseId, 'release_id');
    const releaseDir = path.join(releasesDir, releaseId);
    if (!fs.existsSync(releaseDir)) return null;

    const archiveDir = path.join(sharedDir, 'archives');
    fs.mkdirSync(archiveDir, { recursive: true });
    const archivePath = path.join(archiveDir, `${releaseId}.tar.gz`);
    const tmpPath = `${archivePath}.partial`;

    try {
        await execFileAsync('tar', [
            '-czf', tmpPath,
            '--exclude=./node_modules', '--exclude=./vendor', '--exclude=./.venv',
            '--exclude=./.git', '--exclude=./.proplay', '--exclude=./target',
            '-C', releaseDir, '.',
        ], { maxBuffer: 8 * 1024 * 1024 });
        // Only publish the final name once tar exited 0, so a truncated archive
        // is never mistaken for a restorable release.
        fs.renameSync(tmpPath, archivePath);
        if (pushLog) pushLog(`🗄️  Archived ${releaseId} for later restore (${archivePath}).`);
        return archivePath;
    } catch (e) {
        try { fs.rmSync(tmpPath, { force: true }); } catch {}
        if (pushLog) pushLog(`⚠️  Could not archive ${releaseId}: ${e.message}`, 'stderr');
        return null;
    }
}

/** Unpack an archive written by archiveRelease() into a release directory. */
async function restoreFromArchive({ archivePath, releaseDir, pushLog }) {
    if (!fs.existsSync(archivePath)) {
        throw new Error(`Archived release not found on this server: ${archivePath}`);
    }
    fs.mkdirSync(releaseDir, { recursive: true });
    if (pushLog) pushLog(`🗄️  Restoring release files from ${archivePath}...`);
    await execFileAsync('tar', ['-xzf', archivePath, '-C', releaseDir], {
        maxBuffer: 8 * 1024 * 1024,
    });
}

/** Total bytes under a path, or null if it can't be measured. */
async function diskUsage(target) {
    try {
        const { stdout } = await execFileAsync('du', ['-sb', target]);
        return parseInt(stdout.trim().split(/\s+/)[0], 10);
    } catch {
        return null;
    }
}

/**
 * Fold an existing, physically-installed node_modules into the shared cache
 * (or replace it with a link to an equivalent one already there).
 *
 * This is what converts a site deployed before the shared stores existed:
 * its releases each hold a full private node_modules, and there is nothing to
 * key them by until we hash their lockfile here.
 */
function adoptDepDir({ sharedDir, projectDir, pushLog }) {
    const nodeModules = path.join(projectDir, 'node_modules');
    let stat;
    try {
        stat = fs.lstatSync(nodeModules);
    } catch {
        return 0;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return 0;

    // The manager is unknown at this point (no install ran), so derive it from
    // whichever lockfile is present — the same precedence getInstallCmd uses.
    const lockfile = LOCKFILES.find((f) => fs.existsSync(path.join(projectDir, f)));
    if (!lockfile) return 0;
    const pkgManager = lockfile === 'pnpm-lock.yaml' ? 'pnpm'
        : lockfile === 'yarn.lock' ? 'yarn' : 'npm';
    const key = depCacheKey({ projectDir, pkgManager });
    if (!key) return 0;

    const cacheDir = path.join(depsRoot(sharedDir), key.hash);
    if (fs.existsSync(path.join(cacheDir, COMPLETE_MARKER))) {
        // An equivalent tree is already shared — drop this private copy.
        fs.rmSync(nodeModules, { recursive: true, force: true });
        fs.symlinkSync(cacheDir, nodeModules);
        if (pushLog) pushLog(`♻️  Linked ${projectDir} to the shared dependency cache (deps/${key.hash}).`);
        return 1;
    }
    promoteDepCache({ sharedDir, projectDir, key, pushLog });
    return 1;
}

module.exports = {
    ensureRepoCache,
    resolveCommit,
    materializeRelease,
    releaseWorktreeMetadata,
    depCacheKey,
    linkDepCache,
    promoteDepCache,
    pruneDepCaches,
    repoCacheDir,
    depsRoot,
    archiveRelease,
    restoreFromArchive,
    adoptDepDir,
    diskUsage,
};
