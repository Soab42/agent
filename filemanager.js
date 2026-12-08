'use strict';
const fs = require('fs');
const path = require('path');

const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB read limit
const TEXT_EXTENSIONS = new Set([
    '.js', '.ts', '.jsx', '.tsx', '.json', '.md', '.txt', '.env', '.sh',
    '.py', '.rb', '.php', '.html', '.htm', '.css', '.scss', '.yaml', '.yml',
    '.xml', '.toml', '.ini', '.cfg', '.conf', '.nginx', '.sql', '.log',
    '.gitignore', '.dockerignore', '.editorconfig', '.babelrc', '.prettierrc',
    '.eslintrc', '.htaccess', 'Dockerfile', 'Makefile',
]);

function isTextFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const base = path.basename(filePath);
    if (TEXT_EXTENSIONS.has(ext) || TEXT_EXTENSIONS.has(base)) return true;
    // No extension — try to read first 512 bytes and check for binary chars
    return false;
}

const os = require('os');

// The file manager is a deliberately broad "browse my server" feature
// (gated server-side by SERVER_FILE_*/SITE_FILE_* permissions), so it can't
// be jailed to a single directory the way a site-scoped API would be. It
// CAN be kept out of directories that have no legitimate reason to appear
// in a web-app file browser and whose exposure would be catastrophic —
// credentials, keys, and OS config. Configurable via env for deployments
// that use a different layout than /var/www + /home/<user>/proplay.
//
// /root is included so the explorer can open the home of a server whose SSH
// user is root (the default landing folder resolves to /root there). The
// BLOCKED_SEGMENTS guard below still keeps the sensitive dotfile dirs
// (.ssh/.aws/.gnupg/.docker) out regardless of which root they live under.
const ALLOWED_ROOTS = (process.env.FS_ALLOWED_ROOTS || '/var/www,/home,/root')
    .split(',')
    .map((p) => path.resolve(p.trim()))
    .filter(Boolean);

const BLOCKED_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.docker']);

function safePath(inputPath) {
    if (typeof inputPath !== 'string' || inputPath.includes('\0')) {
        throw new Error('Invalid path');
    }
    // Normalize away ../ segments etc.
    const resolved = path.resolve(inputPath || '/');

    const withinAllowedRoot = ALLOWED_ROOTS.some(
        (root) => resolved === root || resolved.startsWith(root + path.sep),
    );
    if (!withinAllowedRoot) {
        throw new Error(
            `Access denied: "${resolved}" is outside the allowed directories (${ALLOWED_ROOTS.join(', ')})`,
        );
    }

    const segments = resolved.split(path.sep);
    if (segments.some((seg) => BLOCKED_SEGMENTS.has(seg))) {
        throw new Error(`Access denied: "${resolved}" touches a protected directory`);
    }

    return resolved;
}

/** rename(2) replaces a file of the same name without a word. */
function refuseTaken(target) {
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`"${path.basename(target)}" already exists there`);
}

async function handleFileManager(task, socket) {
    const { task_id, action, payload = {} } = task;

    const respond = (data, error = null) => {
        socket.emit('fs:response', { task_id, action, data, error });
    };

    try {
        switch (action) {
            case 'FS_LIST': {
                const dir = safePath(payload.path || '/var/www');
                const isNodeModules = path.basename(dir) === 'node_modules';

                if (isNodeModules) {
                    const items = [{
                        name: 'Listing disabled for performance.md',
                        path: path.join(dir, 'Listing disabled for performance.md'),
                        isDir: false,
                        isSymlink: false,
                        size: 0,
                        mtime: new Date().toISOString(),
                        ext: '.md',
                    }];
                    respond({ path: dir, items });
                    break;
                }

                const entries = fs.readdirSync(dir, { withFileTypes: true });
                const items = entries.map(e => {
                    const fullPath = path.join(dir, e.name);
                    let size = 0;
                    let mtime = null;
                    let isDir = e.isDirectory();
                    if (e.name !== 'node_modules') {
                        try {
                            const stat = fs.statSync(fullPath);
                            size = stat.size;
                            mtime = stat.mtime.toISOString();
                            // A link to a folder, such as a site's `current`, opens like one.
                            isDir = stat.isDirectory();
                        } catch {}
                    }
                    return {
                        name: e.name,
                        path: fullPath,
                        isDir,
                        isSymlink: e.isSymbolicLink(),
                        size,
                        mtime,
                        ext: path.extname(e.name).toLowerCase(),
                    };
                });
                // Dirs first, then files
                items.sort((a, b) => {
                    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
                    return a.name.localeCompare(b.name);
                });
                respond({ path: dir, items });
                break;
            }

            case 'FS_READ': {
                const filePath = safePath(payload.path);
                const stat = fs.statSync(filePath);
                if (stat.isDirectory()) {
                    respond(null, 'Path is a directory');
                    break;
                }
                if (stat.size > MAX_FILE_SIZE) {
                    respond(null, `File too large to edit (${Math.round(stat.size / 1024)}KB > 2MB)`);
                    break;
                }
                const raw = fs.readFileSync(filePath);
                const content = raw.toString('utf8');
                // Saving it again as text would damage it.
                if (!Buffer.from(content, 'utf8').equals(raw) || raw.includes(0)) {
                    respond(null, 'This is not a text file, so it cannot be opened here');
                    break;
                }
                respond({ path: filePath, content, size: stat.size, mtime: stat.mtime.toISOString() });
                break;
            }

            case 'FS_WRITE': {
                const filePath = safePath(payload.path);
                // Ensure parent directory exists
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                fs.writeFileSync(filePath, payload.content || '', 'utf8');
                respond({ path: filePath, saved: true });
                break;
            }

            case 'FS_DELETE': {
                const targetPath = safePath(payload.path);
                fs.rmSync(targetPath, { recursive: true, force: true });
                respond({ path: targetPath, deleted: true });
                break;
            }

            case 'FS_RENAME': {
                const oldPath = safePath(payload.oldPath);
                const newPath = safePath(payload.newPath);
                refuseTaken(newPath);
                fs.renameSync(oldPath, newPath);
                respond({ oldPath, newPath, renamed: true });
                break;
            }

            case 'FS_COPY': {
                const sourcePath = safePath(payload.sourcePath);
                const destPath = safePath(payload.destPath);
                refuseTaken(destPath);
                if (destPath.startsWith(sourcePath + path.sep)) throw new Error('A folder cannot be copied into itself');
                await fs.promises.cp(sourcePath, destPath, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
                respond({ sourcePath, destPath, copied: true });
                break;
            }

            case 'FS_MKDIR': {
                const dirPath = safePath(payload.path);
                fs.mkdirSync(dirPath, { recursive: true });
                respond({ path: dirPath, created: true });
                break;
            }

            case 'FS_CREATE': {
                const filePath = safePath(payload.path);
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                // Don't overwrite if exists
                if (!fs.existsSync(filePath)) {
                    fs.writeFileSync(filePath, '', 'utf8');
                }
                respond({ path: filePath, created: true });
                break;
            }

            default:
                respond(null, `Unknown file manager action: ${action}`);
        }
    } catch (err) {
        socket.emit('fs:response', { task_id, action, data: null, error: err.message });
    }
}

module.exports = { handleFileManager };
