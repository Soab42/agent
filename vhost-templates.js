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

function proxyTemplate({ name, domains, port, maxBodySize }) {
    return `server {
    listen 80;
    server_name ${domains.join(' ')};

${logLines(name)}
${maxBodySize ? `\n    client_max_body_size ${maxBodySize};\n` : ''}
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
function phpLocationBlocks(phpSock, fallbackArgs = '$query_string') {
    return `    location / {
        try_files $uri $uri/ /index.php?${fallbackArgs};
    }

    location ~ \\.php$ {
        include snippets/fastcgi-php.conf;
        fastcgi_pass unix:${phpSock};
        # Resolve the \`current\` symlink on every request: php-fpm's opcache and
        # realpath cache otherwise keep serving the previous release after a deploy.
        fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;
        fastcgi_param DOCUMENT_ROOT $realpath_root;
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
 * WordPress is served by php-fpm straight out of the release root (there is no
 * public/ subdir). Same PHP bits as Laravel, with WordPress's `$args` fallback,
 * plus a block that stops PHP in uploads/ from running — the usual way a
 * compromised plugin turns an upload into a shell.
 */
function wordpressTemplate({ name, domains, docRoot, phpSock }) {
    return `server {
    listen 80;
    server_name ${domains.join(' ')};

${logLines(name)}

    root ${docRoot};
    index index.php index.html;

    client_max_body_size 64M;

    location ~* /uploads/.*\\.php$ {
        deny all;
    }

${phpLocationBlocks(phpSock, '$args')}

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml image/svg+xml;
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

const TEMPLATE_KEYS = ['REACT_SPA', 'STATIC', 'NEXTJS', 'EXPRESS', 'FASTAPI', 'LARAVEL', 'WORDPRESS'];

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
        // Used by the 1-click n8n installer only, so it is not in TEMPLATE_KEYS
        // (the server Nginx page's choices). 16M matches n8n's default
        // N8N_PAYLOAD_SIZE_MAX, so webhooks and form uploads are not cut at nginx's 1M.
        case 'N8N':
            if (!port) throw new Error('port is required for N8N');
            return proxyTemplate({ name, domains, port, maxBodySize: '16M' });
        case 'LARAVEL':
            if (!docRoot) throw new Error('docRoot is required for LARAVEL');
            return laravelTemplate({ name, domains, docRoot, phpSock: resolvePhpSock(phpVersion) });
        case 'WORDPRESS':
            if (!docRoot) throw new Error('docRoot is required for WORDPRESS');
            return wordpressTemplate({ name, domains, docRoot, phpSock: resolvePhpSock(phpVersion) });
        default:
            throw new Error(`Unknown template: ${template}. Valid: ${TEMPLATE_KEYS.join(', ')}`);
    }
}

module.exports = { renderVhostTemplate, TEMPLATE_KEYS, resolvePhpSock, phpLocationBlocks };
