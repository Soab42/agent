'use strict';

const fs = require('fs');
const path = require('path');
const { resolvePhpSock, phpLocationBlocks } = require('./vhost-templates');

const NGINX_CONF_DIR = process.env.NGINX_CONF_DIR || '/etc/nginx/sites-enabled';

const NGINX_DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;
// nginx directives are whitespace-separated and `;`/`{`/`}` are structural.
// Any of these in an interpolated value could break out of the intended
// directive and inject a new one that `nginx -t` would still accept.
const NGINX_UNSAFE_RE = /[;{}\s]/;

/**
 * Validate every value that gets interpolated into generated nginx config.
 * Prevents config injection (e.g. a redirect "to" of `/x; alias /;` exposing
 * the filesystem, or an SSRF proxy_pass) — `nginx -t` only rejects
 * syntactically invalid output, not a well-formed malicious directive.
 */
function validateNginxInputs({ site_name, port, domain, base_path, root_folder, redirects, php_version }) {
    // php_version is interpolated into a fastcgi socket path, so pin the shape
    // before it can reach the filesystem or the config.
    if (php_version !== undefined && php_version !== null && php_version !== '' && !/^\d+\.\d+$/.test(String(php_version))) {
        throw new Error(`Invalid php_version for nginx config: ${php_version}`);
    }
    if (site_name !== undefined && !/^[A-Za-z0-9_.-]+$/.test(String(site_name))) {
        throw new Error(`Invalid site_name for nginx config: ${site_name}`);
    }
    if (port !== undefined && port !== null && port !== '') {
        const p = Number(port);
        if (!Number.isInteger(p) || p < 1 || p > 65535) {
            throw new Error(`Invalid port for nginx config: ${port}`);
        }
    }
    if (domain) {
        for (const token of String(domain).trim().split(/\s+/).filter(Boolean)) {
            if (token !== '_' && !NGINX_DOMAIN_RE.test(token)) {
                throw new Error(`Invalid domain for nginx config: ${token}`);
            }
        }
    }
    for (const [label, val] of [['base_path', base_path], ['root_folder', root_folder]]) {
        if (val && /[;{}\n\r]/.test(String(val))) {
            throw new Error(`Invalid ${label} for nginx config: ${val}`);
        }
    }
    for (const r of redirects || []) {
        if (NGINX_UNSAFE_RE.test(String(r.from)) || NGINX_UNSAFE_RE.test(String(r.to))) {
            throw new Error(`Invalid redirect rule (contains disallowed characters): ${r.from} -> ${r.to}`);
        }
    }
}

function generateNginxConfig({ site_name, framework, port, domain, base_path, root_folder, ssl_enabled, redirects = [], php_version, mcp_auth_path }) {
    validateNginxInputs({ site_name, port, domain, base_path, root_folder, redirects, php_version });
    if (framework === 'MCP_SERVER') {
        // The auth snippet (mcp.js) is the whole point of this branch: an MCP
        // vhost without it would be an open tool endpoint, so refuse to render.
        if (!mcp_auth_path || !path.isAbsolute(mcp_auth_path) || /[;{}\s'"]/.test(mcp_auth_path)) {
            throw new Error(`MCP_SERVER vhost needs a valid auth snippet path, got: ${mcp_auth_path}`);
        }
    }

    let redirectRules = '';

    if (redirects && redirects.length > 0) {
        redirects.forEach(r => {
            const typeStr = r.type === 301 ? 'permanent' : 'redirect';
            let from = r.from;
            if (!from.startsWith('/') && !from.startsWith('^') && !from.startsWith('~')) {
                from = '/' + from;
            }
            redirectRules += `    rewrite ${from} ${r.to} ${typeStr};\n`;
        });
    }

    const sslConfig = ssl_enabled ? `
    listen 443 ssl http2;
    ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;
` : '    listen 80;';

    const httpRedirect = ssl_enabled ? `
server {
    listen 80;
    server_name ${domain || '_'};
    return 301 https://$host$request_uri;
}
` : '';

    let mainConfig;
    if (framework === 'REACT_SPA' || framework === 'STATIC') {
        // REACT_SPA serves the build output (current/[root/]dist); a STATIC
        // site serves the release contents directly (current/[root]).
        const relFolder = framework === 'REACT_SPA'
            ? (root_folder ? path.join('current', root_folder, 'dist') : 'current/dist')
            : (root_folder ? path.join('current', root_folder) : 'current');
        const rootPath = base_path ? path.join(base_path, relFolder) : `/var/www/${site_name}/${relFolder}`;
        mainConfig = `server {
${sslConfig}
    server_name ${domain || '_'};

    access_log /var/log/nginx/${site_name}.access.log;
    error_log /var/log/nginx/${site_name}.error.log;

    root ${rootPath};
    index index.html;

${redirectRules}
    # The release root holds the agent's .env/.npmrc symlinks (and a git
    # worktree's .git file); for a STATIC site that root *is* the docroot,
    # so dotfiles must never be served. ACME challenges stay reachable.
    location ~ /\\.(?!well-known/) {
        deny all;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml;
}
`;
    } else if (framework === 'WORDPRESS') {
        // Same as the installer's vhost (vhost-templates.js), re-rendered here
        // so issuing SSL keeps serving WordPress instead of proxying to a port
        // nothing listens on. The release root is the docroot.
        const relFolder = root_folder ? path.join('current', root_folder) : 'current';
        const appRoot = base_path ? path.join(base_path, relFolder) : `/var/www/${site_name}/${relFolder}`;
        mainConfig = `server {
${sslConfig}
    server_name ${domain || '_'};

    access_log /var/log/nginx/${site_name}.access.log;
    error_log /var/log/nginx/${site_name}.error.log;

    root ${appRoot};
    index index.php index.html;

    client_max_body_size 64M;

    location ~* /uploads/.*\\.php$ {
        deny all;
    }

${redirectRules}
${phpLocationBlocks(resolvePhpSock(php_version), '$args')}

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml;
}
`;
    } else if (framework === 'LARAVEL') {
        // Laravel is served directly by php-fpm out of the release's public/
        // dir — there is no long-running process to proxy to.
        const relFolder = root_folder ? path.join('current', root_folder) : 'current';
        const appRoot = base_path ? path.join(base_path, relFolder) : `/var/www/${site_name}/${relFolder}`;
        mainConfig = `server {
${sslConfig}
    server_name ${domain || '_'};

    access_log /var/log/nginx/${site_name}.access.log;
    error_log /var/log/nginx/${site_name}.error.log;

    root ${appRoot}/public;
    index index.php index.html;

${redirectRules}
${phpLocationBlocks(resolvePhpSock(php_version))}

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml;
}
`;
    } else if (framework === 'MCP_SERVER') {
        // Streamable HTTP: JSON-RPC over POST, answered as JSON or as an SSE
        // stream, plus an optional long-lived GET stream. Buffering is off so
        // progress events are never held back by nginx (the MCP spec asks
        // proxies not to buffer), and the timeouts outlast a long tool call.
        // Every request passes the bearer check in the included snippet first.
        mainConfig = `server {
${sslConfig}
    server_name ${domain || '_'};

    access_log /var/log/nginx/${site_name}.access.log;
    error_log /var/log/nginx/${site_name}.error.log;

${redirectRules}
    location / {
        include ${mcp_auth_path};

        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_cache_bypass $http_upgrade;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
`;
    } else {
        mainConfig = `server {
${sslConfig}
    server_name ${domain || '_'};

    access_log /var/log/nginx/${site_name}.access.log;
    error_log /var/log/nginx/${site_name}.error.log;

${redirectRules}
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

    return httpRedirect + mainConfig;
}

/** The SSL state and redirects of a generated vhost, so a regenerated one keeps them. */
function carryOverVhost(conf) {
    return {
        ssl_enabled: /^\s*listen\s+[^;]*\b443\b[^;]*\bssl\b/m.test(conf),
        redirects: [...conf.matchAll(/^\s*rewrite\s+(\S+)\s+(\S+)\s+(permanent|redirect);/gm)]
            .map(([, from, to, kind]) => ({ from, to, type: kind === 'permanent' ? 301 : 302 })),
    };
}

module.exports = { generateNginxConfig, carryOverVhost };
