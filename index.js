#!/usr/bin/env node
'use strict';

require('dotenv').config();
const { io } = require('socket.io-client');
const { execDeploy } = require('./executor');
const { rollback } = require('./rollback');
const { streamLogs } = require('./log-streamer');
const { handleTerminal } = require('./terminal');
const { issueSsl } = require('./ssl');
const { startMetrics } = require('./metrics');
const { handleFileManager } = require('./filemanager');
const { handleServices } = require('./services');
const { handleSshLogins } = require('./ssh-logins');
const { handleSystemUsers } = require('./system-users');
const { handlePanelSshKey } = require('./panel-ssh-key');
const { handleRedisConfig } = require('./redis-config');
const { handleExec } = require('./exec');
const { handleNginxUpdate, handleNginxGet, handleNginxSave } = require('./nginx-manager');
const { handleVhost } = require('./vhost-manager');
const { handleSiteDelete, handleSiteRestart } = require('./site-manager');
const { handleDbCreds } = require('./db-creds-manager');
const { handleDbQuery } = require('./db-query');
const { handleDbBackup } = require('./db-backup');
const { handleCronExec } = require('./cron-exec');
const { handleQueueWorker } = require('./queue-worker');
const { handleSiteGc } = require('./gc');
const { handleWordpressInstall } = require('./wordpress-installer');
const { handleN8nInstall, handleN8nUpdate } = require('./n8n-installer');


const CONTROL_PLANE_URL = process.env.CONTROL_PLANE_URL || 'http://localhost:3001';
const AGENT_TOKEN = process.env.AGENT_TOKEN;
const METRICS_INTERVAL = parseInt(process.env.METRICS_INTERVAL || '10000', 10);

if (!AGENT_TOKEN) {
    console.error('❌ AGENT_TOKEN environment variable is required');
    process.exit(1);
}

const socket = io(`${CONTROL_PLANE_URL}/agent`, {
    // Report the OS user the agent runs as so the control plane can build
    // correct site paths (/home/<user>/proplay/...) instead of relying on a
    // hand-entered sshUser that may not match this process's actual user.
    auth: { token: AGENT_TOKEN, username: require('os').userInfo().username },
    reconnection: true,
    reconnectionDelay: 3000,
    transports: ['websocket'],
});

let metricsTimer = null;

socket.on('connect', async () => {
    console.log(`✅ Agent connected to control plane: ${CONTROL_PLANE_URL}`);
    // Start sending metrics immediately after connection
    if (metricsTimer) clearInterval(metricsTimer);
    metricsTimer = await startMetrics(socket, METRICS_INTERVAL);
});

// Without this, every handshake failure is silent: the process sits there
// "running" with nothing after the startup line, which is
// indistinguishable from a healthy idle agent. Transport/TLS/DNS problems
// all land here.
socket.on('connect_error', (err) => {
    console.error(
        `❌ Cannot reach control plane at ${CONTROL_PLANE_URL}: ${err.message}` +
        (err.description ? ` (${err.description})` : ''),
    );

    // The most common misconfiguration by far. The control plane is normally the
    // control PANEL origin, which only works because a reverse proxy in front of
    // it forwards /socket.io to the backend (see nginx-app.conf). Point the agent
    // at a panel with no such proxy — a local `next start`, or a deployment where
    // that nginx block is missing — and the handshake reaches Next.js, which has
    // no /socket.io route. We only use the `websocket` transport, so there is no
    // polling fallback to mask it: it surfaces as a timeout or "websocket error"
    // with nothing in any log but this one.
    if (/timeout|websocket error|xhr poll error|400|404/i.test(String(err.message))) {
        console.error(
            '   The origin answered but did not speak Socket.IO. Check that:\n' +
            '     • the reverse proxy in front of this origin forwards /socket.io\n' +
            '       to the backend (nginx-app.conf has the block to copy), or\n' +
            '     • CONTROL_PLANE_URL points straight at the backend — that is what\n' +
            '       local development without a proxy needs (e.g. http://localhost:3000).',
        );
    }
});

socket.on('disconnect', (reason) => {
    // 'io server disconnect' means the handshake reached the control plane and
    // was *rejected* — the gateway hung up on us. In practice that is almost
    // always an AGENT_TOKEN with no matching server row in the database this
    // control plane talks to: a token issued by a different environment, or a
    // server that was deleted from the panel. Reconnecting cannot fix it, so
    // say so instead of retrying quietly forever.
    if (reason === 'io server disconnect') {
        console.error(
            `❌ Control plane rejected this agent (AGENT_TOKEN not recognised by ${CONTROL_PLANE_URL}).\n` +
            `   Re-add this server in the control panel and reinstall with the new token.`,
        );
        return;
    }
    console.warn(`⚠️  Agent disconnected: ${reason}`);
    if (metricsTimer) {
        clearInterval(metricsTimer);
        metricsTimer = null;
    }
});

socket.onAny((event, ...args) => {
    console.log(`📡 Socket Event: ${event}`, JSON.stringify(args));
});

socket.on('task', async (task) => {
    console.log(`📦 Received task: ${task.action} [${task.task_id}]`);

    try {
        switch (task.action) {
            case 'DEPLOY':
                await execDeploy(task, socket);
                break;
            // Rebuilding a pruned release is a deploy of a specific commit —
            // same install/build/nginx/process flow, so it runs through the
            // same handler (see restore_commit / restore_archive in executor.js).
            case 'RESTORE':
                await execDeploy(task, socket);
                break;
            case 'SITE_GC':
                await handleSiteGc(task, socket);
                break;
            case 'ROLLBACK':
                await rollback(task, socket);
                break;
            case 'NGINX_UPDATE':
                await handleNginxUpdate(task, socket);
                break;
            case 'MCP_AUTH_SET':
                await require('./mcp').handleMcpAuthSet(task, socket);
                break;
            case 'NGINX_GET':
                await handleNginxGet(task, socket);
                break;
            case 'NGINX_SAVE':
                await handleNginxSave(task, socket);
                break;
            case 'NGINX_VHOST_LIST':
            case 'NGINX_VHOST_GET':
            case 'NGINX_VHOST_SAVE':
            case 'NGINX_VHOST_CREATE':
            case 'NGINX_VHOST_DELETE':
            case 'NGINX_VHOST_ENABLE':
            case 'NGINX_VHOST_DISABLE':
            case 'NGINX_TEST':
            case 'NGINX_RELOAD':
            case 'NGINX_STATUS':
            case 'NGINX_VHOST_SSL':
                await handleVhost(task, socket);
                break;
            case 'STREAM_LOGS':
                streamLogs(task, socket);
                break;
            case 'TERMINAL':
                handleTerminal(task, socket);
                break;
            case 'ISSUE_SSL':
                await issueSsl(task, socket);
                break;
            case 'FS_LIST':
            case 'FS_READ':
            case 'FS_WRITE':
            case 'FS_DELETE':
            case 'FS_RENAME':
            case 'FS_MKDIR':
            case 'FS_COPY':
            case 'FS_CREATE':
                await handleFileManager(task, socket);
                break;
            case 'SERVICES_LIST':
            case 'SERVICE_START':
            case 'SERVICE_STOP':
            case 'SERVICE_RESTART':
            case 'SERVICE_STATUS':
                await handleServices(task, socket);
                break;
            case 'SSH_LOGINS_WATCH':
                await handleSshLogins(task, socket);
                break;
            case 'SYSTEM_USERS_LIST':
            case 'SYSTEM_USER_CREATE':
            case 'SYSTEM_USER_DELETE':
            case 'SYSTEM_USER_KEY_ADD':
            case 'SYSTEM_USER_KEY_REMOVE':
                await handleSystemUsers(task, socket);
                break;
            case 'PANEL_SSH_KEY_ADD':
                handlePanelSshKey(task, socket);
                break;
            case 'REDIS_CONFIG_GET':
            case 'REDIS_CONFIG_SAVE':
                await handleRedisConfig(task, socket);
                break;
            case 'EXEC':
                await handleExec(task, socket);
                break;
            case 'DB_CREDS_LIST':
            case 'DB_CREDS_SAVE':
            case 'DB_CREDS_DELETE':
            case 'DB_CREDS_GET':
                await handleDbCreds(task, socket);
                break;
            case 'DB_QUERY':
                await handleDbQuery(task, socket);
                break;
            case 'DB_DUMP':
            case 'DB_RESTORE':
            case 'DB_BACKUP_DELETE':
                await handleDbBackup(task, socket);
                break;
            case 'CRON_RUN_COMMAND':
                handleCronExec(task, socket);
                break;
            case 'QUEUE_WORKER_START':
            case 'QUEUE_WORKER_STOP':
            case 'QUEUE_WORKER_RESTART':
            case 'QUEUE_WORKER_DELETE':
            case 'QUEUE_WORKER_STATUS':
                await handleQueueWorker(task, socket);
                break;
            case 'SITE_DELETE':
                await handleSiteDelete(task, socket);
                break;
            case 'SITE_RESTART':
                await handleSiteRestart(task, socket);
                break;
            case 'WORDPRESS_INSTALL':
                await handleWordpressInstall(task, socket);
                break;
            case 'N8N_INSTALL':
                await handleN8nInstall(task, socket);
                break;
            case 'N8N_UPDATE':
                await handleN8nUpdate(task, socket);
                break;
            default:
                console.warn(`Unknown action: ${task.action}`);
        }
    } catch (err) {
        console.error(`Task failed: ${err.message}`);
        socket.emit('deploy:status', {
            siteId: task.site_id,
            status: 'FAILED',
        });
    }
});


process.on('SIGTERM', () => {
    if (metricsTimer) clearInterval(metricsTimer);
    socket.disconnect();
    process.exit(0);
});

console.log(`🚀 Proplay Agent starting... connecting to ${CONTROL_PLANE_URL}`);
