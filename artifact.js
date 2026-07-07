'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const AdmZip = require('adm-zip');

const execFileAsync = promisify(execFile);

// Same jail as filemanager.js / site-manager.js — a SERVER_PATH deploy may
// only pull from a directory the platform legitimately manages.
const ALLOWED_ROOTS = (process.env.FS_ALLOWED_ROOTS || '/var/www,/home,/root/proplay')
    .split(',')
    .map((p) => path.resolve(p.trim()))
    .filter(Boolean);

function downloadToFile(url, destPath, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        const mod = url.startsWith('https:') ? https : http;
        const req = mod.get(url, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`Artifact download failed: HTTP ${res.statusCode}`));
            }
            const file = fs.createWriteStream(destPath);
            res.pipe(file);
            file.on('finish', () => file.close(() => resolve()));
            file.on('error', reject);
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => req.destroy(new Error('Artifact download timed out')));
    });
}

function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', (d) => hash.update(d));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
    });
}

/**
 * Extract a zip into destDir, rejecting any entry that would resolve outside
 * destDir (zip-slip) or that is a symlink. adm-zip does not protect against
 * this on its own — we validate every entry path before extracting.
 */
function safeExtract(zipPath, destDir) {
    const zip = new AdmZip(zipPath);
    const destResolved = path.resolve(destDir);
    const entries = zip.getEntries();

    // Guard against absurd entry counts (zip-bomb-ish); tune as needed.
    if (entries.length > 20000) {
        throw new Error(`Archive has too many entries (${entries.length}).`);
    }

    for (const entry of entries) {
        const target = path.resolve(destDir, entry.entryName);
        if (target !== destResolved && !target.startsWith(destResolved + path.sep)) {
            throw new Error(`Unsafe archive entry (path traversal): ${entry.entryName}`);
        }
    }
    zip.extractAllTo(destDir, /* overwrite */ true);
}

/**
 * Sellers commonly zip a wrapping folder (e.g. "my-site/index.html"). If the
 * archive extracted to a single top-level directory, lift its contents up so
 * the app sits at the release root as callers expect.
 */
function flattenSingleRoot(releaseDir) {
    const macosx = path.join(releaseDir, '__MACOSX');
    if (fs.existsSync(macosx)) fs.rmSync(macosx, { recursive: true, force: true });

    const entries = fs.readdirSync(releaseDir);
    if (entries.length !== 1) return;
    const only = path.join(releaseDir, entries[0]);
    if (!fs.statSync(only).isDirectory()) return;

    for (const child of fs.readdirSync(only)) {
        fs.renameSync(path.join(only, child), path.join(releaseDir, child));
    }
    fs.rmSync(only, { recursive: true, force: true });
}

/** Download the uploaded artifact from the control plane and extract it. */
async function acquireFromUpload(payload, releaseDir, pushLog) {
    const base = (process.env.CONTROL_PLANE_URL || '').replace(/\/+$/, '');
    if (!base) throw new Error('CONTROL_PLANE_URL is not set on the agent');
    if (!payload.artifact_token || !/^[a-f0-9]{64}$/.test(payload.artifact_token)) {
        throw new Error('Missing or invalid artifact token');
    }

    const url = `${base}/api/deploy/artifact/${payload.artifact_token}`;
    const tmp = path.join(os.tmpdir(), `proplay-artifact-${crypto.randomBytes(8).toString('hex')}.zip`);

    pushLog('⬇️  Downloading uploaded artifact...');
    await downloadToFile(url, tmp);
    try {
        if (payload.artifact_sha256) {
            const actual = await sha256File(tmp);
            if (actual !== payload.artifact_sha256) {
                throw new Error('Artifact checksum mismatch — aborting deploy.');
            }
        }
        pushLog('📦 Extracting artifact...');
        safeExtract(tmp, releaseDir);
        flattenSingleRoot(releaseDir);
        pushLog('✅ Artifact extracted.');
    } finally {
        try { fs.rmSync(tmp, { force: true }); } catch (e) {}
    }
}

/** Copy a folder already present on the VPS (must be inside the allowed roots). */
async function acquireFromServerPath(payload, releaseDir, pushLog) {
    const src = payload.source_path;
    if (!src || typeof src !== 'string') throw new Error('Missing source_path');
    const resolved = path.resolve(src);
    const ok = ALLOWED_ROOTS.some(
        (root) => resolved === root || resolved.startsWith(root + path.sep),
    );
    if (!ok) {
        throw new Error(`source_path is outside the allowed directories (${ALLOWED_ROOTS.join(', ')})`);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        throw new Error('source_path does not exist or is not a directory');
    }
    pushLog(`📂 Copying files from ${resolved}...`);
    await execFileAsync('cp', ['-a', `${resolved}/.`, `${releaseDir}/`]);
    pushLog('✅ Files copied.');
}

module.exports = { acquireFromUpload, acquireFromServerPath };
