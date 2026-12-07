'use strict';

/**
 * WORDPRESS_INSTALL — the 1-click WordPress installer.
 *
 * Runs on the server as the agent user: checks PHP-FPM is there, connects to
 * MySQL/MariaDB with a saved admin credential, creates the database + user, downloads WordPress into a
 * release dir under <base>/releases, writes wp-config.php, points `current`
 * at the release (the same layout deploys use, see release-store.js) and adds
 * the nginx vhost. The admin account is created by WordPress's own web
 * installer afterwards.
 *
 * Progress goes back as `installer:response` messages: {task_id, log} lines
 * while it runs, then one {task_id, done: true, success, error?} message.
 */

const { mysqlConnectionOptions } = require('./mysql-connect');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { renderVhostTemplate, resolvePhpSock } = require('./vhost-templates');
const { sanitizeFileName } = require('./vhost-manager');
const { loadCreds } = require('./db-creds-manager');
const { decrypt } = require('./crypto-utils');

const execFileAsync = promisify(execFile);

const NGINX_CONF_DIR = process.env.NGINX_CONF_DIR || '/etc/nginx/sites-enabled';
const WORDPRESS_URL = 'https://wordpress.org/latest.tar.gz';

// Identifiers and the password end up inside SQL and PHP string literals, so
// the charset is restricted (and SQL values still escaped): no quote, backslash
// or `$` can get through to break out of either. The wp_ prefix is what keeps
// this installer away from accounts it did not create (root, other sites).
const DB_IDENT_RE = /^wp_[a-z0-9_]{1,29}$/;
const DB_PASSWORD_RE = /^[A-Za-z0-9_@%+=.\-]{12,64}$/;
const RELEASE_ID_RE = /^[A-Za-z0-9_.\-]+$/;
const DOMAIN_RE = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

function validate(payload) {
    const { site_name, domain, base_path, release_id, db_name, db_user, db_password, php_version } = payload;
    if (!base_path || !path.isAbsolute(base_path) || /[;{}\n\r\0]/.test(base_path) || base_path.split('/').includes('..')) {
        throw new Error(`Invalid base path: ${base_path}`);
    }
    if (!domain || !DOMAIN_RE.test(domain)) throw new Error(`Invalid domain: ${domain}`);
    if (!release_id || !RELEASE_ID_RE.test(release_id)) throw new Error('Invalid release id');
    if (!DB_IDENT_RE.test(db_name || '')) throw new Error('Database name must be wp_ followed by lowercase letters, digits or underscores (max 32).');
    if (!DB_IDENT_RE.test(db_user || '')) throw new Error('Database user must be wp_ followed by lowercase letters, digits or underscores (max 32).');
    if (!DB_PASSWORD_RE.test(db_password || '')) throw new Error('Database password must be 12-64 characters of letters, digits and _@%+=.-');
    if (!payload.admin_credential_id || typeof payload.admin_credential_id !== 'string') throw new Error('A database admin connection is required.');
    if (php_version && !/^\d+\.\d+$/.test(php_version)) throw new Error(`Invalid PHP version: ${php_version}`);
    // Throws on anything that is not a plain file name.
    sanitizeFileName(`${site_name}.conf`, NGINX_CONF_DIR);
}

/**
 * Connect with a DB admin credential saved on this agent (the same store the
 * Databases feature uses). The mysql CLI via sudo is deliberately not used: it
 * is not in the agent's sudoers allowlist, and the client's `system` command
 * would make it a root shell if it were.
 */
async function connectAdmin({ admin_credential_id, db_host, db_port }) {
    let mysql;
    try {
        mysql = require('mysql2/promise');
    } catch {
        throw new Error('The MySQL driver (mysql2) is not installed on this agent.');
    }
    const cred = loadCreds().find((c) => c.id === admin_credential_id);
    if (!cred) throw new Error('The selected database admin connection was not found on this server.');

    let password;
    try {
        password = decrypt(cred.passwordEnc);
    } catch (err) {
        throw new Error(`Could not decrypt the selected database admin password: ${err.message}`);
    }
    try {
        return await mysql.createConnection(mysqlConnectionOptions({
            host: db_host || 'localhost',
            port: db_port || 3306,
            user: cred.username,
            password,
            database: cred.dbName || undefined,
            connectTimeout: 10000,
        }));
    } catch (err) {
        throw new Error(
            `Could not connect to MySQL/MariaDB with the selected admin connection (${err.message}). ` +
            'Check that a MySQL or MariaDB server is installed and running on this server.',
        );
    }
}

const PRIVILEGE_ERRORS = new Set(['ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_ERROR', 'ER_CANT_CREATE_USER_WITH_GRANT']);

function privilegeHint(err) {
    if (!err || !PRIVILEGE_ERRORS.has(err.code)) return err;
    return new Error(
        `The selected database admin connection lacks privileges (${err.message}). ` +
        'It needs CREATE, CREATE USER and GRANT OPTION (for example the root account).',
    );
}

async function checkStack(phpVersion) {
    // The vhost needs a php-fpm socket; resolvePhpSock says which one is missing.
    return { phpSock: resolvePhpSock(phpVersion || null) };
}

async function createDatabase(conn, { db_name, db_user, db_password }) {
    // Never adopt something that already exists: re-using a name would let a
    // request take over another database or account. A retry after a failed
    // attempt gets fresh generated names from the control plane.
    // (information_schema, not SHOW DATABASES LIKE: `_` is a LIKE wildcard.)
    try {
        const [dbs] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [db_name]);
        if (Number(dbs[0].n) !== 0) throw new Error(`A database named ${db_name} already exists; refusing to reuse it.`);
        const [users] = await conn.query('SELECT COUNT(*) AS n FROM mysql.user WHERE User = ?', [db_user]);
        if (Number(users[0].n) !== 0) throw new Error(`A MySQL user named ${db_user} already exists; refusing to reuse it.`);
    } catch (err) {
        throw privilegeHint(err);
    }

    // Plain CREATE (no IF NOT EXISTS) so a race with the checks above fails
    // instead of adopting. The identifier is regex-validated, hence safe in
    // backticks; user and password go through client-side `?` escaping.
    let createdDb = false;
    let createdUser = false;
    try {
        await conn.query(`CREATE DATABASE \`${db_name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        createdDb = true;
        await conn.query('CREATE USER ?@? IDENTIFIED BY ?', [db_user, 'localhost', db_password]);
        createdUser = true;
        await conn.query(`GRANT ALL PRIVILEGES ON \`${db_name}\`.* TO ?@?`, [db_user, 'localhost']);
        await conn.query('FLUSH PRIVILEGES');
    } catch (err) {
        // Remove only what this call created, so a failure leaves nothing behind.
        if (createdUser) await conn.query('DROP USER ?@?', [db_user, 'localhost']).catch(() => {});
        if (createdDb) await conn.query(`DROP DATABASE \`${db_name}\``).catch(() => {});
        throw privilegeHint(err);
    }
}

function salt() {
    // Printable, quote-free and `$`-free so it is safe inside a PHP '...' string.
    return crypto.randomBytes(48).toString('base64').replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' }[c]));
}

function wpConfig({ db_name, db_user, db_password }) {
    const keys = ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'];
    const salts = keys.map((k) => `define( '${k}', '${salt()}' );`).join('\n');
    return `<?php
/** Generated by Proplay's WordPress installer. */
define( 'DB_NAME', '${db_name}' );
define( 'DB_USER', '${db_user}' );
define( 'DB_PASSWORD', '${db_password}' );
define( 'DB_HOST', 'localhost' );
define( 'DB_CHARSET', 'utf8mb4' );
define( 'DB_COLLATE', '' );

${salts}

$table_prefix = 'wp_';

define( 'WP_DEBUG', false );
// php-fpm owns wp-content, so updates and plugin installs can write directly
// instead of asking for FTP credentials.
define( 'FS_METHOD', 'direct' );

if ( ! defined( 'ABSPATH' ) ) {
	define( 'ABSPATH', __DIR__ . '/' );
}
require_once ABSPATH . 'wp-settings.php';
`;
}

/**
 * dirs 755 / files 644 for the owner-run tree. wp-config.php holds the DB
 * password, so it is 640 and handed to php-fpm's group instead of being world
 * readable; wp-content is group-writable for uploads and plugin installs.
 *
 * The handover uses plain `chgrp` (no sudo): install.sh puts the agent user in
 * www-data, and a file's owner may chgrp it to any group they belong to. A
 * sudoers rule for chgrp is deliberately avoided, since path wildcards there
 * can be abused with extra arguments. Failure aborts the install: the only
 * alternatives are a world-readable wp-config.php or a site that can't write.
 */
async function setPermissions(releaseDir, log) {
    await execFileAsync('find', [releaseDir, '-type', 'd', '-exec', 'chmod', '755', '{}', '+']);
    await execFileAsync('find', [releaseDir, '-type', 'f', '-exec', 'chmod', '644', '{}', '+']);
    const wpConfigPath = path.join(releaseDir, 'wp-config.php');
    // The blanket 644 above must never be the final state of the DB password file.
    fs.chmodSync(wpConfigPath, 0o640);

    const webGroup = ['www-data', 'nginx', 'apache'].find((g) => {
        try { return fs.readFileSync('/etc/group', 'utf8').split('\n').some((l) => l.startsWith(`${g}:`)); } catch { return false; }
    });
    if (!webGroup) {
        throw new Error('No web server group (www-data/nginx/apache) found on this server; is nginx and PHP-FPM installed?');
    }
    try {
        const wpContent = path.join(releaseDir, 'wp-content');
        await execFileAsync('chgrp', ['-R', webGroup, wpContent]);
        await execFileAsync('find', [wpContent, '-type', 'd', '-exec', 'chmod', '775', '{}', '+']);
        await execFileAsync('find', [wpContent, '-type', 'f', '-exec', 'chmod', '664', '{}', '+']);
        await execFileAsync('chgrp', [webGroup, wpConfigPath]);
    } catch (err) {
        const user = os.userInfo().username;
        const msg = `Could not hand wp-content and wp-config.php to the ${webGroup} group (${(err.stderr || err.message).trim().split('\n')[0]}). ` +
            `Run "sudo usermod -aG ${webGroup} ${user}" and restart the agent (sudo systemctl restart proplay-agent), then retry.`;
        log(msg);
        throw new Error(msg);
    }
}

/** Where `current` pointed before a switch, or null when there was none. */
function readCurrent(siteRoot) {
    try { return fs.readlinkSync(path.join(siteRoot, 'current')); } catch { return null; }
}

function switchCurrent(siteRoot, releaseDir) {
    // Build the new link beside `current` and rename over it: rename is atomic,
    // so nginx never sees a missing `current`.
    const currentLink = path.join(siteRoot, 'current');
    const tmpLink = path.join(siteRoot, `.current-${crypto.randomBytes(4).toString('hex')}`);
    fs.symlinkSync(releaseDir, tmpLink);
    fs.renameSync(tmpLink, currentLink);
    return currentLink;
}

/**
 * Writes the site's vhost and reloads nginx, or puts back what was there.
 * `template` defaults to WORDPRESS; other installers pass their own (n8n: N8N + port).
 */
async function writeVhost({ site_name, domain, currentLink, phpVersion, template = 'WORDPRESS', port }, log) {
    const confPath = sanitizeFileName(`${site_name}.conf`, NGINX_CONF_DIR);
    const config = renderVhostTemplate(template, {
        name: site_name,
        domains: [domain],
        docRoot: currentLink,
        phpVersion: phpVersion || null,
        port,
    });

    const hadFile = fs.existsSync(confPath);
    const backup = hadFile ? fs.readFileSync(confPath, 'utf8') : null;
    const sudoWrite = async (content) => {
        const tmp = path.join(os.tmpdir(), `nginx-${crypto.randomBytes(8).toString('hex')}.conf`);
        fs.writeFileSync(tmp, content, { mode: 0o644 });
        try {
            await execFileAsync('sudo', ['-n', 'mv', tmp, confPath]);
        } finally {
            try { fs.rmSync(tmp, { force: true }); } catch { /* already moved */ }
        }
    };

    await sudoWrite(config);
    try {
        await execFileAsync('sudo', ['-n', 'nginx', '-t']);
        await execFileAsync('sudo', ['-n', 'systemctl', 'reload', 'nginx']);
    } catch (err) {
        // A vhost that fails `nginx -t` would take every other site down on the
        // next reload, so put back exactly what was there before.
        if (backup !== null) await sudoWrite(backup);
        else await execFileAsync('sudo', ['-n', 'rm', '-f', confPath]);
        throw new Error(`nginx rejected the generated config: ${(err.stderr || err.message).trim()}`);
    }
    log(`nginx vhost written to ${confPath}`);
}

/** Drops what createDatabase made, for a later step that failed. Best-effort: the original error matters more. */
async function dropDatabase(payload, log) {
    try {
        const conn = await connectAdmin(payload);
        try {
            await conn.query('DROP USER ?@?', [payload.db_user, 'localhost']).catch(() => {});
            await conn.query(`DROP DATABASE \`${payload.db_name}\``).catch(() => {});
        } finally {
            await conn.end().catch(() => {});
        }
    } catch (err) {
        log(`Could not remove database ${payload.db_name} after the failed install (${err.message}); drop it manually.`);
    }
}

async function installWordpress(payload, log) {
    validate(payload);
    const { site_name, domain, base_path, release_id, php_version } = payload;

    log('Checking PHP-FPM and MySQL/MariaDB...');
    await checkStack(php_version);
    const conn = await connectAdmin(payload);

    log(`Creating database ${payload.db_name} and user ${payload.db_user}...`);
    try {
        await createDatabase(conn, payload);
    } finally {
        await conn.end().catch(() => {});
    }

    // Everything after this point can fail with the DB and user already created.
    let currentLink;
    let previousCurrent = null;
    const releaseDir = path.join(base_path, 'releases', release_id);
    try {
        fs.mkdirSync(releaseDir, { recursive: true });

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-install-'));
        try {
            const tarball = path.join(tmpDir, 'wordpress.tar.gz');
            log(`Downloading ${WORDPRESS_URL}...`);
            await execFileAsync('curl', ['-fsSL', '--max-time', '300', '-o', tarball, WORDPRESS_URL]);

            log('Extracting WordPress...');
            await execFileAsync('tar', ['-xzf', tarball, '--strip-components=1', '-C', releaseDir]);
            if (!fs.existsSync(path.join(releaseDir, 'wp-settings.php'))) {
                throw new Error('The downloaded archive does not look like WordPress (wp-settings.php missing).');
            }

            log('Writing wp-config.php with fresh salts...');
            fs.writeFileSync(path.join(releaseDir, 'wp-config.php'), wpConfig(payload), { mode: 0o640 });

            log('Setting file permissions...');
            await setPermissions(releaseDir, log);
        } catch (err) {
            fs.rmSync(releaseDir, { recursive: true, force: true });
            throw err;
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        log('Pointing current at the new release...');
        previousCurrent = readCurrent(base_path);
        currentLink = switchCurrent(base_path, releaseDir);

        log('Configuring nginx...');
        await writeVhost({ site_name, domain, currentLink, phpVersion: php_version }, log);

    } catch (err) {
        // Leave nothing half-made: no orphaned DB/user, and `current` back where it was.
        if (currentLink) {
            try {
                if (previousCurrent) switchCurrent(base_path, previousCurrent);
                else fs.rmSync(currentLink, { force: true });
            } catch { /* best-effort */ }
            fs.rmSync(releaseDir, { recursive: true, force: true });
        }
        await dropDatabase(payload, log);
        throw err;
    }

    return { releaseDir, currentLink };
}

async function handleWordpressInstall(task, socket) {
    const { task_id, payload = {} } = task;
    const log = (line) => socket.emit('installer:response', { task_id, log: line });

    try {
        const data = await installWordpress(payload, log);
        socket.emit('installer:response', { task_id, done: true, success: true, data });
    } catch (err) {
        console.error(`WordPress install failed: ${err.message}`);
        socket.emit('installer:response', { task_id, done: true, success: false, error: err.message });
    }
}

module.exports = { handleWordpressInstall, wpConfig, validate, writeVhost, switchCurrent, readCurrent };
