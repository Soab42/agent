'use strict';
const { mysqlConnectionOptions } = require('./mysql-connect');
const { loadCreds } = require('./db-creds-manager');
const { decrypt } = require('./crypto-utils');

let pg;
let mysql;

try {
    pg = require('pg');
    mysql = require('mysql2/promise');
} catch (err) {
    console.warn('Database drivers (pg, mysql2) not found. Database queries may fail.');
}

// The panel's socket takes 1 MB in one message. A larger one closes the
// connection of the whole agent, with every deploy and log that uses it.
const MAX_ANSWER = 900 * 1024;

// Dates, times and intervals stay the text that Postgres writes. As a JS Date a
// day without a time moves to the day before on servers east of Greenwich.
const AS_TEXT = new Set([1082, 1083, 1114, 1184, 1186, 1266]);
const pgTypes = {
    getTypeParser: (oid, format) => (AS_TEXT.has(oid) && format !== 'binary' ? (value) => value : pg.types.getTypeParser(oid, format)),
};

const columnsOf = (fields) => (Array.isArray(fields) ? fields.filter(Boolean).map((f) => f.name) : []);

/** What one statement answered: its rows, the names of the columns and how many rows it touched. */
function fromPg(result) {
    // Several statements in one query give several results. The last one counts.
    const last = Array.isArray(result) ? result[result.length - 1] : result;
    return { rows: last.rows, columns: columnsOf(last.fields), affected: last.fields && last.fields.length ? null : last.rowCount };
}

function fromMysql([rows, fields]) {
    return Array.isArray(rows)
        ? { rows, columns: columnsOf(fields), affected: null }
        : { rows, columns: [], affected: rows.affectedRows };
}

/**
 * Runs `statements` one after the other on one connection, so that settings
 * such as FOREIGN_KEY_CHECKS still count for the next one. If one fails, the
 * rows written before it are rolled back (MySQL cannot take back CREATE, ALTER
 * and DROP).
 */
async function runAll(statements, run) {
    let answer = { rows: [], columns: [], affected: 0 };
    await run('START TRANSACTION');
    for (let i = 0; i < statements.length; i++) {
        try {
            answer = await run(statements[i]);
        } catch (err) {
            await run('ROLLBACK').catch(() => {});
            throw new Error(`Statement ${i + 1} of ${statements.length}: ${err.message}`);
        }
    }
    await run('COMMIT');
    return answer;
}

async function executePgQuery(host, port, database, user, password, query, params, statements) {
    if (!pg) throw new Error('Postgres driver (pg) not installed on agent');

    const client = new pg.Client({ host, port, database, user, password, types: pgTypes, connectionTimeoutMillis: 10000 });
    // Without this a connection that breaks later ends the whole agent.
    client.on('error', () => {});
    try {
        await client.connect();
        // Only pass params when present — a param-less simple query is required
        // for statements the extended protocol can't prepare.
        const run = async (sql, values) => fromPg(values && values.length ? await client.query(sql, values) : await client.query(sql));
        return statements ? await runAll(statements, run) : await run(query, params);
    } finally {
        await client.end().catch(() => {});
    }
}

async function executeMysqlQuery(host, port, database, user, password, query, params, statements) {
    if (!mysql) throw new Error('MySQL driver (mysql2) not installed on agent');

    const connection = await mysql.createConnection({
        ...mysqlConnectionOptions({ host, port, database, user, password }),
        // The same as above, and numbers too large for JS arrive as text.
        dateStrings: true, supportBigNumbers: true,
    });
    connection.on('error', () => {});
    try {
        // connection.execute() uses the prepared-statement protocol, which
        // rejects many admin/DDL statements (e.g. CREATE USER, GRANT). Use the
        // plain query protocol when there are no params to bind.
        const run = async (sql, values) => fromMysql(values && values.length ? await connection.execute(sql, values) : await connection.query(sql));
        return statements ? await runAll(statements, run) : await run(query, params);
    } finally {
        await connection.end().catch(() => {});
    }
}

async function handleDbQuery(task, socket) {
    const { task_id, action, payload = {} } = task;

    const respond = (data, error = null, info) => {
        socket.emit('db:query_response', { task_id, action, data, error, info });
    };

    try {
        const { credentialId, query, queryOverride, params, statements } = payload;
        const creds = loadCreds();
        const cred = creds.find(c => c.id === credentialId);

        if (!cred) {
            return respond(null, 'Credential not found on this server');
        }

        let password;
        try {
            password = decrypt(cred.passwordEnc);
        } catch (decryptErr) {
            return respond(null, `Database password decryption failed for credential [${credentialId}]: ${decryptErr.message}`);
        }
        const { dbName, username } = cred;

        // Host and engine are passed in payload because they aren't sensitive but needed for connection
        const { host, port, engine } = payload;

        const execute = engine === 'postgres' ? executePgQuery : executeMysqlQuery;
        const { rows, columns, affected } = await execute(host, port, dbName, username, password, queryOverride || query, params, Array.isArray(statements) && statements.length ? statements : undefined);

        if (tooLarge(rows)) {
            return respond(null, `The answer is larger than ${MAX_ANSWER / 1024} KB. Ask for fewer rows or columns.`);
        }
        respond(rows, null, { columns, affected, statements: Array.isArray(statements) ? statements.length : undefined });
    } catch (err) {
        // A refused connection has its reasons in `errors` and an empty message.
        respond(null, err.message || (err.errors && err.errors.map((e) => e.message).join(', ')) || err.code || 'The database did not answer.');
    }
}

function tooLarge(rows) {
    return Array.isArray(rows) && Buffer.byteLength(JSON.stringify(rows, (_, v) => (typeof v === 'bigint' ? String(v) : v)) || '') > MAX_ANSWER;
}

module.exports = { handleDbQuery, fromPg, fromMysql, runAll, tooLarge, pgTypes };
