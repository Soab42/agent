'use strict';
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const { loadCreds, getProplayDir } = require('./db-creds-manager');
const { decrypt } = require('./crypto-utils');

const execFileAsync = promisify(execFile);

// Dumps live under the agent's own persistent dir (same convention as
// db_credentials.json), never under a site's deploy path — a backup must
// outlive a redeploy/rollback of the site it came from.
function backupsDir(dbInstanceId) {
    const dir = path.join(getProplayDir(), 'backups', dbInstanceId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}

function resolveCredential(credentialId) {
    const creds = loadCreds();
    const cred = creds.find((c) => c.id === credentialId);
    if (!cred) throw new Error('Credential not found on this server');
    const password = decrypt(cred.passwordEnc);
    return { dbName: cred.dbName, username: cred.username, password };
}

async function dumpPostgres({ host, port, username, password, dbName, filePath }) {
    await execFileAsync(
        'pg_dump',
        ['-h', host || 'localhost', '-p', String(port), '-U', username, '-f', filePath, dbName],
        { env: { ...process.env, PGPASSWORD: password }, maxBuffer: 1024 * 1024 * 100 },
    );
}

async function dumpMysql({ host, port, username, password, dbName, filePath }) {
    // mysqldump has no "write to file" flag of its own — capture stdout and
    // write it ourselves, same as backend/src/databases/databases.service.ts's
    // exportDatabase() does for the backend-direct MySQL export path.
    const { stdout } = await execFileAsync(
        'mysqldump',
        ['-h', host || 'localhost', '-P', String(port), '-u', username, dbName],
        { env: { ...process.env, MYSQL_PWD: password }, maxBuffer: 1024 * 1024 * 200 },
    );
    fs.writeFileSync(filePath, stdout, { mode: 0o600 });
}

async function restorePostgres({ host, port, username, password, dbName, filePath }) {
    await execFileAsync(
        'psql',
        ['-h', host || 'localhost', '-p', String(port), '-U', username, '-d', dbName, '-f', filePath],
        { env: { ...process.env, PGPASSWORD: password }, maxBuffer: 1024 * 1024 * 100 },
    );
}

// mysql (unlike psql's -f) reads its script from stdin, not a flag — pipe
// the dump file in rather than loading it into memory first.
function restoreMysql({ host, port, username, password, dbName, filePath }) {
    return new Promise((resolve, reject) => {
        const proc = spawn('mysql', ['-h', host || 'localhost', '-P', String(port), '-u', username, dbName], {
            env: { ...process.env, MYSQL_PWD: password },
        });
        let stderr = '';
        proc.stderr.on('data', (d) => (stderr += d));
        proc.on('error', reject);
        proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(stderr || `mysql exited with code ${code}`))));
        fs.createReadStream(filePath).pipe(proc.stdin);
    });
}

async function handleDbBackup(task, socket) {
    const { task_id, action, payload = {} } = task;
    // Reuses the generic db:query_response channel — the backend resolves
    // pending tasks purely by task_id, not by which named event fired (see
    // backend/src/agent-gateway/agent.gateway.ts's db:*_response handlers,
    // which are all functionally identical dispatch-by-task_id lookups).
    const respond = (data, error = null) => {
        socket.emit('db:query_response', { task_id, action, data, error });
    };

    try {
        const { credentialId, dbInstanceId, host, port, engine } = payload;
        if (!credentialId || !dbInstanceId) {
            return respond(null, 'credentialId and dbInstanceId are required');
        }
        // Only DUMP/RESTORE actually run pg_dump/mysqldump/psql/mysql and need to
        // know which one — DELETE just removes a file by name, no engine involved.
        if ((action === 'DB_DUMP' || action === 'DB_RESTORE') && !engine) {
            return respond(null, 'engine is required');
        }

        let cred;
        try {
            cred = resolveCredential(credentialId);
        } catch (err) {
            return respond(null, err.message);
        }

        const dir = backupsDir(dbInstanceId);

        if (action === 'DB_DUMP') {
            const fileName = `${cred.dbName}-${Date.now()}.sql`;
            const filePath = path.join(dir, fileName);
            const args = { host, port, dbName: cred.dbName, username: cred.username, password: cred.password, filePath };

            if (engine === 'postgres') await dumpPostgres(args);
            else if (engine === 'mysql') await dumpMysql(args);
            else return respond(null, `Unsupported engine: ${engine}`);

            const { size } = fs.statSync(filePath);
            fs.chmodSync(filePath, 0o600);
            respond({ fileName, sizeBytes: size });
        } else if (action === 'DB_RESTORE') {
            const { fileName } = payload;
            if (!fileName) return respond(null, 'fileName is required');
            const filePath = path.join(dir, fileName);
            if (!fs.existsSync(filePath)) return respond(null, `Backup file not found: ${fileName}`);

            const args = { host, port, dbName: cred.dbName, username: cred.username, password: cred.password, filePath };
            if (engine === 'postgres') await restorePostgres(args);
            else if (engine === 'mysql') await restoreMysql(args);
            else return respond(null, `Unsupported engine: ${engine}`);

            respond({ restored: true });
        } else if (action === 'DB_BACKUP_DELETE') {
            const { fileName } = payload;
            if (!fileName) return respond(null, 'fileName is required');
            const filePath = path.join(dir, fileName);
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            respond({ deleted: true });
        } else {
            respond(null, `Unknown database backup action: ${action}`);
        }
    } catch (err) {
        respond(null, err.message);
    }
}

module.exports = { handleDbBackup };
