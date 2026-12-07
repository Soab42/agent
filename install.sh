#!/bin/bash
# Proplay Agent Installation Script
#
# The whole script is one function, called on the last line. It is usually run
# as `curl ... | bash -s -- ...`, where bash reads the script itself from stdin:
# without the function, any command that reads stdin (apt/dpkg maintainer
# scripts, debconf) swallows the rest of the script, and bash exits 0 at the
# end of input with the agent never installed. bash parses the function in full
# before running any of it, so nothing is left on stdin to swallow.
main() {

set -e

echo "🚀 Installing Proplay Agent..."

TOKEN=""
CONTROL_PLANE=""
GIT_TOKEN=""
ENCRYPTION_KEY=""
AGENT_USER="$USER" # Default to current user

# Optional stack provisioning (Custom servers). Without --provision none of
# this runs and the script behaves exactly as before.
PROVISION=0
SERVER_TYPE="web"
PHP_VERSION=""
NODE_VERSION=""
DB_ENGINE=""
INSTALL_REDIS=0

# Parse arguments
while [[ "$#" -gt 0 ]]; do
    case $1 in
        --token) TOKEN="$2"; shift ;;
        --control-plane) CONTROL_PLANE="$2"; shift ;;
        --git-token) GIT_TOKEN="$2"; shift ;;
        --encryption-key) ENCRYPTION_KEY="$2"; shift ;;
        --user) AGENT_USER="$2"; shift ;;
        --provision) PROVISION=1 ;;
        --server-type) SERVER_TYPE="$2"; shift ;;
        --php) PHP_VERSION="$2"; shift ;;
        --node) NODE_VERSION="$2"; shift ;;
        --db) DB_ENGINE="$2"; shift ;;
        --redis) INSTALL_REDIS=1 ;;
        *) echo "Unknown parameter passed: $1"; exit 1 ;;
    esac
    shift
done

if [ -z "$TOKEN" ] || [ -z "$CONTROL_PLANE" ]; then
    echo "❌ Missing required arguments: --token or --control-plane"
    exit 1
fi

if [ "$PROVISION" -eq 1 ]; then
    case "$SERVER_TYPE" in web|database|worker) ;; *) echo "❌ Invalid --server-type '$SERVER_TYPE' (web|database|worker)"; exit 1 ;; esac
    case "$DB_ENGINE" in ""|mysql|mariadb|postgresql) ;; *) echo "❌ Invalid --db '$DB_ENGINE' (mysql|mariadb|postgresql)"; exit 1 ;; esac
    case "$PHP_VERSION" in ""|8.1|8.2|8.3|8.4) ;; *) echo "❌ Invalid --php '$PHP_VERSION' (8.1-8.4)"; exit 1 ;; esac
    case "$NODE_VERSION" in ""|[0-9]*) ;; *) echo "❌ Invalid --node '$NODE_VERSION'"; exit 1 ;; esac
fi

# Create user if it doesn't exist
if ! id -u "$AGENT_USER" >/dev/null 2>&1; then
    echo "👤 Creating user '$AGENT_USER'..."
    sudo useradd -m -s /bin/bash "$AGENT_USER"
    sudo usermod -aG sudo "$AGENT_USER"
fi

# nginx and php-fpm run as www-data and serve sites from ~/proplay/<site>, so
# they must be able to pass through the agent user's home. Ubuntu creates homes
# 0750; o+x allows traversal to known paths without listing the directory.
AGENT_HOME="$(getent passwd "$AGENT_USER" | cut -d: -f6)"
if [ -n "$AGENT_HOME" ] && [ -d "$AGENT_HOME" ]; then
    sudo chmod o+x "$AGENT_HOME"
fi

# Grant sudo only for the specific operations the agent daemon actually
# performs (nginx/systemd management, certbot, apt package installs). A
# blanket NOPASSWD:ALL means any command-injection bug anywhere in the agent
# (or a compromised dependency) is instant, unconditional root — this scopes
# the blast radius to "can manage nginx/services/certs", not "is root".
echo "🛡️ Configuring scoped sudo permissions for '$AGENT_USER'..."

SYSTEMCTL_BIN="$(command -v systemctl || echo /usr/bin/systemctl)"
NGINX_BIN="$(command -v nginx || echo /usr/sbin/nginx)"
MV_BIN="$(command -v mv || echo /usr/bin/mv)"
RM_BIN="$(command -v rm || echo /usr/bin/rm)"
LN_BIN="$(command -v ln || echo /usr/bin/ln)"
CERTBOT_BIN="$(command -v certbot || echo /usr/bin/certbot)"
APT_GET_BIN="$(command -v apt-get || echo /usr/bin/apt-get)"
SHUTDOWN_BIN="$(command -v shutdown || echo /sbin/shutdown)"
UFW_BIN="$(command -v ufw || echo /usr/sbin/ufw)"
FUSER_BIN="$(command -v fuser || echo /usr/bin/fuser)"
DOCKER_BIN="$(command -v docker || echo /usr/bin/docker)"

# Name matters: sudo applies the LAST matching rule and reads sudoers.d in
# lexical order. Panel SSH provisioning also installs
# /etc/sudoers.d/proplay-admin ("proplay ALL=(ALL:ALL) ALL", password
# required) for the same user; "proplay-proplay" sorts after it, so these
# NOPASSWD rules win for the commands below and the agent never blocks on a
# password prompt.
SUDOERS_FILE="/etc/sudoers.d/proplay-$AGENT_USER"
SUDOERS_CONTENT="# Managed by Proplay agent install.sh — do not edit by hand.
Cmnd_Alias PROPLAY_SYSTEMCTL = $SYSTEMCTL_BIN start *, $SYSTEMCTL_BIN stop *, $SYSTEMCTL_BIN restart *, $SYSTEMCTL_BIN reload *, $SYSTEMCTL_BIN enable *, $SYSTEMCTL_BIN disable *, $SYSTEMCTL_BIN daemon-reload, $SYSTEMCTL_BIN show *
Cmnd_Alias PROPLAY_NGINX = $NGINX_BIN -t, $MV_BIN * /etc/nginx/sites-enabled/*, $MV_BIN * /etc/nginx/sites-available/*, $MV_BIN * /etc/nginx/conf.d/*, $RM_BIN -f /etc/nginx/sites-enabled/*, $RM_BIN /etc/nginx/sites-enabled/*, $RM_BIN -f /etc/nginx/sites-available/*, $RM_BIN -f /etc/nginx/conf.d/*, $LN_BIN -sf /etc/nginx/sites-available/* /etc/nginx/sites-enabled/*
Cmnd_Alias PROPLAY_CERTBOT = $CERTBOT_BIN *
Cmnd_Alias PROPLAY_APT = $APT_GET_BIN update, $APT_GET_BIN update -y, $APT_GET_BIN upgrade -y, $APT_GET_BIN install -y *
Cmnd_Alias PROPLAY_MISC = $SHUTDOWN_BIN -r +0, $UFW_BIN status verbose, $FUSER_BIN /var/lib/dpkg/lock-frontend
Cmnd_Alias PROPLAY_DOCKER = $DOCKER_BIN ps -a --format *, $DOCKER_BIN system prune -f

$AGENT_USER ALL=(root) NOPASSWD: PROPLAY_SYSTEMCTL, PROPLAY_NGINX, PROPLAY_CERTBOT, PROPLAY_APT, PROPLAY_MISC, PROPLAY_DOCKER
"

TMP_SUDOERS="$(mktemp)"
echo "$SUDOERS_CONTENT" > "$TMP_SUDOERS"
if sudo visudo -c -f "$TMP_SUDOERS" > /dev/null 2>&1; then
    sudo cp "$TMP_SUDOERS" "$SUDOERS_FILE"
    sudo chmod 0440 "$SUDOERS_FILE"
    echo "✅ Scoped sudoers rules installed at $SUDOERS_FILE"
else
    echo "❌ Generated sudoers file failed validation — not installing it (agent will have no sudo access; re-run with corrected paths)."
    sudo visudo -c -f "$TMP_SUDOERS" || true
fi
rm -f "$TMP_SUDOERS"

# 0. Provision the requested stack (Custom servers only). Runs before the
# agent so a failed stack install stops here rather than leaving a half-set-up
# agent behind. Every step checks first, so re-running is safe.
if [ "$PROVISION" -eq 1 ]; then
    . /etc/os-release 2>/dev/null || true
    case "${ID:-}:${VERSION_ID:-}" in
        ubuntu:22.04|ubuntu:24.04) OS_FAMILY="ubuntu" ;;
        debian:12) OS_FAMILY="debian" ;;
        *)
            echo "❌ Unsupported OS '${PRETTY_NAME:-unknown}'. --provision supports Ubuntu 22.04/24.04 and Debian 12."
            exit 1
            ;;
    esac
    export DEBIAN_FRONTEND=noninteractive
    echo "🧱 Provisioning $SERVER_TYPE server stack on ${PRETTY_NAME}..."

    pkg_installed() { dpkg -s "$1" > /dev/null 2>&1; }
    apt_install() { sudo apt-get install -y "$@"; }

    sudo apt-get update -y
    apt_install ca-certificates curl gnupg lsb-release

    if [ "$SERVER_TYPE" = "web" ] && ! pkg_installed nginx; then
        echo "⚙️ Installing nginx..."
        apt_install nginx
        sudo systemctl enable --now nginx
    fi

    if [ -n "$PHP_VERSION" ] && [ "$SERVER_TYPE" != "database" ] && ! pkg_installed "php${PHP_VERSION}-fpm"; then
        echo "⚙️ Installing PHP $PHP_VERSION..."
        if [ "$OS_FAMILY" = "ubuntu" ]; then
            apt_install software-properties-common
            sudo add-apt-repository -y ppa:ondrej/php
        else
            sudo curl -fsSL https://packages.sury.org/php/apt.gpg -o /usr/share/keyrings/deb.sury.org-php.gpg
            echo "deb [signed-by=/usr/share/keyrings/deb.sury.org-php.gpg] https://packages.sury.org/php/ $VERSION_CODENAME main" \
                | sudo tee /etc/apt/sources.list.d/php.list > /dev/null
        fi
        sudo apt-get update -y
        apt_install "php${PHP_VERSION}-fpm" "php${PHP_VERSION}-cli" "php${PHP_VERSION}-mysql" \
            "php${PHP_VERSION}-pgsql" "php${PHP_VERSION}-mbstring" "php${PHP_VERSION}-xml" \
            "php${PHP_VERSION}-curl" "php${PHP_VERSION}-zip" "php${PHP_VERSION}-bcmath" \
            "php${PHP_VERSION}-intl" "php${PHP_VERSION}-gd" "php${PHP_VERSION}-redis"
        sudo systemctl enable --now "php${PHP_VERSION}-fpm"
    fi

    if [ -n "$PHP_VERSION" ] && [ "$SERVER_TYPE" != "database" ] && ! command -v composer > /dev/null 2>&1; then
        echo "⚙️ Installing Composer..."
        EXPECTED_SIG="$(curl -fsSL https://composer.github.io/installer.sig)"
        curl -fsSL https://getcomposer.org/installer -o /tmp/composer-setup.php
        ACTUAL_SIG="$(php -r "echo hash_file('sha384', '/tmp/composer-setup.php');")"
        if [ "$EXPECTED_SIG" != "$ACTUAL_SIG" ]; then
            rm -f /tmp/composer-setup.php
            echo "❌ Composer installer checksum mismatch"
            exit 1
        fi
        sudo php /tmp/composer-setup.php --quiet --install-dir=/usr/local/bin --filename=composer
        rm -f /tmp/composer-setup.php
    fi

    # Install the requested Node major unless that major is already present.
    if [ -n "$NODE_VERSION" ] && [ "$SERVER_TYPE" != "database" ]; then
        CURRENT_NODE_MAJOR="$(node -v 2>/dev/null | sed 's/^v//; s/\..*//' || true)"
        if [ "$CURRENT_NODE_MAJOR" != "$NODE_VERSION" ]; then
            echo "⚙️ Installing Node.js $NODE_VERSION..."
            curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION}.x" | sudo -E bash -
            apt_install nodejs
        fi
    fi

    if [ -n "$DB_ENGINE" ] && [ "$SERVER_TYPE" != "worker" ]; then
        case "$DB_ENGINE" in
            mysql)
                DB_PKG="mysql-server"; DB_SERVICE="mysql"
                # MySQL 8.4 LTS ships in Ubuntu 24.04 only; elsewhere use the distro default.
                ;;
            mariadb) DB_PKG="mariadb-server"; DB_SERVICE="mariadb" ;;
            postgresql) DB_PKG="postgresql"; DB_SERVICE="postgresql" ;;
        esac
        if [ "$DB_ENGINE" = "mysql" ] && [ "$OS_FAMILY" = "debian" ]; then
            # Debian 12 has no mysql-server package; MariaDB is the drop-in.
            echo "❌ MySQL is not packaged for Debian 12. Choose MariaDB or PostgreSQL."
            exit 1
        fi
        if ! pkg_installed "$DB_PKG"; then
            echo "⚙️ Installing $DB_ENGINE..."
            apt_install "$DB_PKG"
        fi
        sudo systemctl enable --now "$DB_SERVICE"
    fi

    if [ "$INSTALL_REDIS" -eq 1 ] && ! pkg_installed redis-server; then
        echo "⚙️ Installing Redis..."
        apt_install redis-server
        sudo systemctl enable --now redis-server
    fi

    echo "✅ Stack provisioned"
fi

# The WordPress installer hands wp-config.php/wp-content to php-fpm's group with
# a plain `chgrp`, which only works for a file owner who belongs to that group.
# (Not a sudoers rule: path wildcards there can be abused with extra arguments.)
# Runs here, as the installing user, once nginx/php exist; usermod -aG is idempotent.
if getent group www-data > /dev/null 2>&1 && \
   { command -v nginx > /dev/null 2>&1 || compgen -G "/usr/sbin/php-fpm*" > /dev/null 2>&1 || [ "$PROVISION" -eq 1 ]; }; then
    echo "👥 Adding '$AGENT_USER' to the www-data group..."
    sudo usermod -aG www-data "$AGENT_USER"
fi

# Docker sites are built and run by the agent itself (docker build/run/compose),
# which needs the daemon socket. Without this every Docker deploy fails with
# "permission denied ... docker.sock". Membership is root-equivalent, as any
# Docker access is; it only applies when Docker is installed.
if getent group docker > /dev/null 2>&1; then
    echo "🐳 Adding '$AGENT_USER' to the docker group..."
    sudo usermod -aG docker "$AGENT_USER"
fi

echo "📦 Setting up environment..."

# 1. Install Node.js 22.x if not installed
if ! command -v node > /dev/null 2>&1; then
    echo "⚙️ Installing Node.js..."
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y nodejs
fi

# 1b. The agent runs Node sites under PM2, and the default deploy scripts use
# pnpm. Neither ships with Node.
for tool in pm2 pnpm; do
    if ! command -v "$tool" > /dev/null 2>&1; then
        echo "⚙️ Installing $tool..."
        sudo npm install -g "$tool"
    fi
done

# 2. Download the agent
# The new copy is built next to the current one and swapped in only once it is
# complete. Re-running this script must never leave a server without an agent
# because a download or `npm install` failed halfway.
echo "📂 Downloading Agent..."
AGENT_DIR="/opt/proplay-agent"
STAGE_DIR="$(sudo mktemp -d "$AGENT_DIR.new.XXXXXX")"
trap 'cd /; sudo rm -rf -- "$STAGE_DIR"' EXIT
sudo chown "$(id -u):$(id -g)" "$STAGE_DIR"
cd "$STAGE_DIR"

# Clone the standalone agent repository
if [ -n "$GIT_TOKEN" ]; then
    git clone --depth=1 "https://$GIT_TOKEN@github.com/Soab42/agent.git" .
else
    git clone --depth=1 https://github.com/Soab42/agent.git .
fi

echo "📦 Installing Dependencies..."
npm install --production --silent
chmod +x update.sh

# 3. Create .env file
echo "🔑 Finalizing configuration..."
(umask 077; cat <<EOF > .env
CONTROL_PLANE_URL=$CONTROL_PLANE
AGENT_TOKEN=$TOKEN
ENCRYPTION_KEY=$ENCRYPTION_KEY
EOF
)

# The files above belong to whoever runs this script (root, when the panel
# provisions over SSH); hand them to the agent user so update.sh (git pull as
# that user) and the service itself can use them. mktemp made the folder 0700.
sudo chmod 755 "$STAGE_DIR"
sudo chown -R "$AGENT_USER:$AGENT_USER" "$STAGE_DIR"

cd /
OLD_DIR="$STAGE_DIR.old"
if [ -e "$AGENT_DIR" ]; then
    sudo mv -T "$AGENT_DIR" "$OLD_DIR"
fi
if ! sudo mv -T "$STAGE_DIR" "$AGENT_DIR"; then
    if [ -e "$OLD_DIR" ]; then sudo mv -T "$OLD_DIR" "$AGENT_DIR"; fi
    echo "❌ Could not put the new agent in $AGENT_DIR; the previous one was kept."
    exit 1
fi
trap - EXIT
sudo rm -rf -- "$OLD_DIR"

# PM2 hosts the sites (Node apps, queue workers). Its daemon gets a systemd
# unit of its own: spawned by the agent instead, it lives in the agent's
# cgroup, so every agent restart or update killed every site, and nothing
# brought them back. The unit also resurrects the saved process list on boot.
PM2_BIN="$(command -v pm2)"
PM2_UNIT="pm2-$AGENT_USER"
echo "⚙️ Registering $PM2_UNIT service..."
sudo env PATH="$PATH" "$PM2_BIN" startup systemd -u "$AGENT_USER" --hp "$AGENT_HOME" > /dev/null
if ! sudo systemctl is-active --quiet "$PM2_UNIT"; then
    # A daemon the agent already started would stay in the agent's cgroup:
    # save its process list, stop it, and let the unit resurrect the list.
    if sudo -u "$AGENT_USER" -H env PATH="$PATH" "$PM2_BIN" ping > /dev/null 2>&1; then
        sudo -u "$AGENT_USER" -H env PATH="$PATH" "$PM2_BIN" save > /dev/null 2>&1 || true
        sudo -u "$AGENT_USER" -H env PATH="$PATH" "$PM2_BIN" kill > /dev/null 2>&1 || true
    fi
    sudo systemctl start "$PM2_UNIT"
fi

# 4. Create Systemd Service
echo "⚙️ Registering System Service..."

# Dynamically resolve Node.js executable and PATH
NODE_EXEC=$(command -v node)
if [ -z "$NODE_EXEC" ]; then
    NODE_EXEC="/usr/bin/node"
fi

cat <<EOF | sudo tee /etc/systemd/system/proplay-agent.service > /dev/null
[Unit]
Description=Proplay Server Agent
After=network.target $PM2_UNIT.service
Wants=$PM2_UNIT.service

[Service]
Type=simple
User=$AGENT_USER
WorkingDirectory=/opt/proplay-agent
ExecStart=$NODE_EXEC index.js
Restart=always
Environment="PATH=$PATH"
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

# 5. Start Service
sudo systemctl daemon-reload
sudo systemctl enable proplay-agent
sudo systemctl restart proplay-agent

echo "✅ Proplay Agent installed and running successfully in the background!"
}

main "$@"
