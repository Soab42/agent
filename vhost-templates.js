'use strict';

const fs = require('fs');

/**
 * Standalone nginx vhost templates for the server-level Nginx manager.
 * These are intentionally decoupled from generateNginxConfig() in nginx.js,
 * which is tied to the Proplay deploy layout (/var/www/<site>/current/dist).
 *
 * All templates render HTTP-only (listen 80) — referencing letsencrypt certs
 * that don't exist yet would make `nginx -t` fail and roll back the create.
 */

function logLines(name) {
    return `    access_log /var/log/nginx/${name}.access.log;
    error_log /var/log/nginx/${name}.error.log;`;
}

function staticTemplate({ name, domains, docRoot, spa }) {
    const fallback = spa ? '/index.html' : '=404';
    return `server {
    listen 80;
    server_name ${domains.join(' ')};

${logLines(name)}

    root ${docRoot};
    index index.html;

    location / {
        try_files $uri $uri/ ${fallback};
    }

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml image/svg+xml;
}
`;
}

function proxyTemplate({ name, domains, port }) {
    return `server {
    listen 80;
    server_name ${domains.join(' ')};

${logLines(name)}

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 86400;
    }
}
`;
}

/**
 * The PHP-serving location blocks shared by this file's LARAVEL template and
 * the deploy-layout generator in nginx.js — kept in one place so the two
 * Laravel paths (standalone vhost vs deployed Site) can't drift apart.
 */
function phpLocationBlocks(phpSock) {
    return `    location / {
        try_files $uri $uri/ /index.php?$query_string;
    }

    location ~ \\.php$ {
        include snippets/fastcgi-php.conf;
        fastcgi_pass unix:${phpSock};
    }

    location ~ /\\.ht {
        deny all;
    }`;
}

function laravelTemplate({ name, domains, docRoot, phpSock }) {
    return `server {
    listen 80;
    server_name ${domains.join(' ')};

${logLines(name)}

    root ${docRoot}/public;
    index index.php index.html;

${phpLocationBlocks(phpSock)}
}
`;
}

/**
 * Find a PHP-FPM unix socket. Uses the requested version if given,
 * otherwise picks the highest installed version.
 */
function resolvePhpSock(phpVersion) {
    if (phpVersion) {
        const sock = `/run/php/php${phpVersion}-fpm.sock`;
        if (!fs.existsSync(sock)) {
            throw new Error(`PHP-FPM socket not found at ${sock} — is php${phpVersion}-fpm installed and running?`);
        }
        return sock;
    }
    let candidates = [];
    try {
        candidates = fs.readdirSync('/run/php')
            .filter(f => /^php\d+\.\d+-fpm\.sock$/.test(f))
            .sort((a, b) => parseFloat(b.match(/php(\d+\.\d+)/)[1]) - parseFloat(a.match(/php(\d+\.\d+)/)[1]));
    } catch (e) {}
    if (candidates.length === 0) {
        throw new Error('No PHP-FPM socket found in /run/php — install php-fpm or specify a PHP version.');
    }
    return `/run/php/${candidates[0]}`;
}

const TEMPLATE_KEYS = ['REACT_SPA', 'STATIC', 'NEXTJS', 'EXPRESS', 'FASTAPI', 'LARAVEL'];

/**
 * Render a vhost config for the given template.
 * @param {string} template one of TEMPLATE_KEYS
 * @param {object} opts { name, domains, port?, docRoot?, phpVersion? }
 */
function renderVhostTemplate(template, { name, domains, port, docRoot, phpVersion }) {
    if (!Array.isArray(domains) || domains.length === 0) {
        throw new Error('At least one domain is required');
    }
    switch (template) {
        case 'REACT_SPA':
            if (!docRoot) throw new Error('docRoot is required for REACT_SPA');
            return staticTemplate({ name, domains, docRoot, spa: true });
        case 'STATIC':
            if (!docRoot) throw new Error('docRoot is required for STATIC');
            return staticTemplate({ name, domains, docRoot, spa: false });
        case 'NEXTJS':
        case 'EXPRESS':
        case 'FASTAPI':
            if (!port) throw new Error(`port is required for ${template}`);
            return proxyTemplate({ name, domains, port });
        case 'LARAVEL':
            if (!docRoot) throw new Error('docRoot is required for LARAVEL');
            return laravelTemplate({ name, domains, docRoot, phpSock: resolvePhpSock(phpVersion) });
        default:
            throw new Error(`Unknown template: ${template}. Valid: ${TEMPLATE_KEYS.join(', ')}`);
    }
}

module.exports = { renderVhostTemplate, TEMPLATE_KEYS, resolvePhpSock, phpLocationBlocks };
