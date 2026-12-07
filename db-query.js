'use strict';
const { mysqlConnectionOptions } = require('./mysql-connect');
const { loadCreds } = require('./db-creds-manager');
const { decrypt } = require('./crypto-utils');

let pgClient;
let mysql;

try {
    pgClient = require('pg').Client;
    mysql = require('mysql2/promise');
} catch (err) {
    console.warn('Database drivers (pg, mysql2) not found. Database queries may fail.');
}

async function executePgQuery(host, port, database, user, password, query, params) {
    if (!pgClient) throw new Error('Postgres driver (pg) not installed on agent');

    const client = new pgClient({ host, port, database, user, password });
    await client.connect();
    try {
        // Only pass params when present — a param-less simple query is required
        // for statements the extended protocol can't prepare.
        const res = params && params.length
            ? await client.query(query, params)
            : await client.query(query);
        return res.rows;
    } finally {
        await client.end();
    }
}

async function executeMysqlQuery(host, port, database, user, password, query, params) {
    if (!mysql) throw new Error('MySQL driver (mysql2) not installed on agent');

    const connection = await mysql.createConnection(mysqlConnectionOptions({ host, port, database, user, password }));
    try {
        // connection.execute() uses the prepared-statement protocol, which
        // rejects many admin/DDL statements (e.g. CREATE USER, GRANT). Use the
        // plain query protocol when there are no params to bind.
        const [rows] = params && params.length
            ? await connection.execute(query, params)
            : await connection.query(query);
        return rows;
    } finally {
        await connection.end();
    }
}

async function handleDbQuery(task, socket) {
    const { task_id, action, payload = {} } = task;

    const respond = (data, error = null) => {
        socket.emit('db:query_response', { task_id, action, data, error });
    };

    try {
        const { credentialId, query, queryOverride, params } = payload;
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

        const result = await (engine === 'postgres'
            ? executePgQuery(host, port, dbName, username, password, queryOverride || query, params)
            : executeMysqlQuery(host, port, dbName, username, password, queryOverride || query, params));

        respond(result);
    } catch (err) {
        respond(null, err.message);
    }
}

module.exports = { handleDbQuery };
