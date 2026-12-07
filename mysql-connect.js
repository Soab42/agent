const fs = require('fs');

// A MySQL/MariaDB on this machine is reached through its Unix socket. MySQL 8.4
// (Ubuntu 24.04's default) authenticates with caching_sha2_password, whose first
// login needs TLS or the server's RSA key over TCP; mysql2 refuses both by
// default, so a TCP login to 127.0.0.1 fails. The socket is a local-only
// channel that the server and mysql2 both treat as secure, and it is also how
// PHP/WordPress talk to a local database with DB_HOST 'localhost'.
const LOCAL_HOSTS = new Set(['', 'localhost', '127.0.0.1', '::1']);
const DEFAULT_SOCKETS = ['/var/run/mysqld/mysqld.sock', '/run/mysqld/mysqld.sock', '/tmp/mysql.sock'];

function isSocket(p) {
    try {
        return fs.statSync(p).isSocket();
    } catch {
        return false;
    }
}

/**
 * mysql2 connection options: the local socket for a local host when one
 * exists, otherwise TCP to host:port as given.
 */
function mysqlConnectionOptions({ host, port, ...rest }, sockets = DEFAULT_SOCKETS) {
    const h = String(host || '').trim().toLowerCase();
    if (LOCAL_HOSTS.has(h)) {
        const socketPath = sockets.find(isSocket);
        if (socketPath) return { ...rest, socketPath };
    }
    return { ...rest, host: host || 'localhost', port: Number(port) || 3306 };
}

module.exports = { mysqlConnectionOptions, LOCAL_HOSTS };
