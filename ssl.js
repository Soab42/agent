'use strict';

const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);

// Same validators as vhost-manager.js's issueSsl — kept consistent so every
// certbot invocation on the agent validates domain/email the same way.
const DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;
const EMAIL_RE = /^[^\s@"';$`|&<>]+@[^\s@"';$`|&<>]+\.[^\s@"';$`|&<>]+$/;

async function issueSsl(task, socket) {
    const { domain, site_id, email } = task.payload;

    try {
        if (!domain || !DOMAIN_RE.test(domain)) {
            throw new Error(`Invalid domain: ${domain}`);
        }
        if (!email || !EMAIL_RE.test(email)) {
            throw new Error(`Invalid email: ${email}`);
        }

        // Check if certbot is installed
        try {
            await execFileAsync('certbot', ['--version']);
        } catch (e) {
            console.log('⚠️ certbot not found. Attempting to install...');
            socket.emit('deploy:log', { deployId: task.task_id, message: 'certbot not found. Attempting to install...', stream: 'stdout' });

            if (process.platform === 'linux') {
                await execFileAsync('sudo', ['apt-get', 'update']);
                await execFileAsync('sudo', ['apt-get', 'install', '-y', 'certbot', 'python3-certbot-nginx']);
                console.log('✅ certbot installed successfully.');
            } else {
                throw new Error('certbot is not installed and automatic installation is only supported on Linux. Please install certbot manually.');
            }
        }

        console.log(`🔒 Requesting SSL for domain: ${domain} (Email: ${email})`);
        // execFile (no shell) — domain/email can never be interpreted as
        // shell syntax no matter what characters slip past validation above.
        const { stdout } = await execFileAsync('sudo', [
            'certbot', 'certonly', '--nginx',
            '-d', domain,
            '--non-interactive', '--agree-tos',
            '-m', email,
            // Certbot keeps this for renewals. Without it Nginx goes on with the
            // old certificate until something else reloads it.
            '--deploy-hook', 'systemctl reload nginx',
        ]);

        console.log(`✅ SSL Issued for ${domain}`);
        socket.emit('ssl:response', {
            task_id: task.task_id,
            success: true,
            message: `SSL Successfully issued for ${domain}`,
            stdout
        });

        socket.emit('site:status', { siteId: site_id, status: 'SSL_READY' });
    } catch (err) {
        console.error(`❌ SSL Issue failed: ${err.message}`);
        socket.emit('ssl:response', {
            task_id: task.task_id,
            error: err.message
        });
    }
}

module.exports = { issueSsl };
