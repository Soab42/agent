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

# The one thing that may manage system users as root. It lives here and not in
# the agent's repository because the agent's user owns that folder: it could
# rewrite the script and run anything as root.
USERS_HELPER="/usr/local/sbin/proplay-users"
echo "👥 Installing $USERS_HELPER..."
sudo tee "$USERS_HELPER" > /dev/null <<'PROPLAY_USERS'
#!/bin/bash
# Managed by Proplay agent install.sh — do not edit by hand.
#
# Manages the system users Proplay created, and the SSH keys of those users and
# of the agent's own. It refuses every other account, and any of its own users
# that was given more rights on the server since: adding a key to such an
# account would hand those rights to the agent.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
cd /
GROUP=proplay-users
KEY_TYPE='(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)'

die() { echo "$1" >&2; exit 1; }
in_group() { [[ " $(id -nG -- "$1" 2>/dev/null) " == *" $GROUP "* ]]; }
home_of() { getent passwd -- "$1" | cut -d: -f6; }

# Files in a home are only touched as their owner, so a symlink there leads nowhere new.
as_user() {
    local user="$1"; shift
    timeout 10 runuser -u "$user" -- env -i PATH=/usr/bin:/bin HOME="$(home_of "$user")" "$@"
}

own_user() {
    [[ "$1" =~ ^[a-z][a-z0-9-]{0,31}$ ]] && in_group "$1" || die "Proplay does not manage the user '$1'."
    local group
    for group in $(id -nG -- "$1"); do
        case "$group" in
            "$1"|"$GROUP"|users|www-data) ;;
            *) die "'$1' was added to the group '$group' on the server. Manage this user there." ;;
        esac
    done
    [ "$(id -u -- "$1")" -ge 1000 ] || die "'$1' is a system account."
}

key_user() { [ -n "${SUDO_USER:-}" ] && [ "$1" = "$SUDO_USER" ] && [ "$1" != root ] || own_user "$1"; }

read_line() {
    local line
    IFS= read -r -n 16384 line || [ -n "$line" ] || die "No key given."
    printf '%s' "$line"
}

case "${1:-}" in
    list)
        # name, uid, "agent" or "managed", and the authorized_keys file in base64.
        # The group only exists once a user was created.
        { [ -z "${SUDO_USER:-}" ] || [ "$SUDO_USER" = root ] || echo "$SUDO_USER"; { getent group "$GROUP" || true; } | cut -d: -f4 | tr ',' '\n'; } | while read -r user; do
            [ -n "$user" ] && id -u -- "$user" > /dev/null 2>&1 || continue
            kind=managed; [ "$user" != "${SUDO_USER:-}" ] || kind=agent
            keys="$(as_user "$user" sh -c '[ ! -f "$HOME/.ssh/authorized_keys" ] || head -c 262144 "$HOME/.ssh/authorized_keys"' 2> /dev/null < /dev/null | base64 -w0 || true)"
            printf '%s\t%s\t%s\t%s\n' "$user" "$(id -u -- "$user")" "$kind" "$keys"
        done
        ;;
    create)
        user="${2:-}"
        [[ "$user" =~ ^[a-z][a-z0-9-]{0,31}$ ]] || die "Use lowercase letters, digits and dashes, starting with a letter."
        ! getent passwd -- "$user" > /dev/null || die "There is already a user '$user' on this server."
        ! getent group -- "$user" > /dev/null || die "'$user' is the name of a group on this server. Choose another name."
        [ ! -e "/home/$user" ] && [ ! -L "/home/$user" ] || die "/home/$user already exists."
        getent group "$GROUP" > /dev/null || groupadd --system "$GROUP"
        # No password is set, so the only way in is an SSH key.
        useradd --create-home --home-dir "/home/$user" --shell /bin/bash --user-group --groups "$GROUP" -- "$user"
        chmod 0750 "/home/$user"
        ;;
    delete)
        user="${2:-}"
        own_user "$user"
        [ "$user" != "${SUDO_USER:-}" ] || die "The agent runs as this user."
        [ "$(home_of "$user")" = "/home/$user" ] || die "The home folder of '$user' was moved. Remove this user on the server."
        usermod --lock --expiredate 1 -- "$user"
        crontab -r -u "$user" 2> /dev/null || true
        for _ in 1 2 3 4 5; do
            pkill -KILL -u "$user" || break
            sleep 0.5
        done
        userdel --remove -- "$user" 2> /dev/null || ! getent passwd -- "$user" > /dev/null || die "The user '$user' could not be removed."
        ;;
    key-add)
        user="${2:-}"
        key_user "$user"
        key="$(read_line)"
        [[ "$key" =~ ^$KEY_TYPE\ [A-Za-z0-9+/]+=*(\ [[:print:]]*)?$ ]] || die "That is not an SSH public key."
        ssh-keygen -l -f /dev/stdin <<< "$key" > /dev/null 2>&1 || die "That is not a valid SSH public key."
        printf '%s\n' "$key" | as_user "$user" sh -c '
            set -e; umask 077; mkdir -p "$HOME/.ssh"; cd "$HOME/.ssh"
            # A file that does not end in a newline would swallow the new key.
            [ ! -s authorized_keys ] || [ -z "$(tail -c 1 authorized_keys)" ] || echo >> authorized_keys
            cat >> authorized_keys' || die "The key could not be saved for '$user'."
        ;;
    key-remove)
        user="${2:-}"
        key_user "$user"
        line="$(read_line)"
        [ -n "$line" ] || die "No key given."
        printf '%s\n' "$line" | as_user "$user" sh -c '
            set -e; umask 077; cd "$HOME/.ssh"
            cat > .proplay-remove; trap "rm -f .proplay-remove .proplay-keys" EXIT
            # 1 means no line is left, which is fine.
            grep -vxF -f .proplay-remove authorized_keys > .proplay-keys || [ $? -eq 1 ]
            cat .proplay-keys > authorized_keys' || die "The key could not be removed from '$user'."
        ;;
    *)
        die "Usage: proplay-users list | create <user> | delete <user> | key-add <user> | key-remove <user>"
        ;;
esac
PROPLAY_USERS
sudo chown root:root "$USERS_HELPER"
sudo chmod 0755 "$USERS_HELPER"

# Same idea for Redis' configuration: the agent may change that one file and
# restart that one service, and a file Redis cannot start with is put back.
REDIS_HELPER="/usr/local/sbin/proplay-redis"
echo "🧰 Installing $REDIS_HELPER..."
sudo tee "$REDIS_HELPER" > /dev/null <<'PROPLAY_REDIS'
#!/bin/bash
# Managed by Proplay agent install.sh — do not edit by hand.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
cd /
CONF=/etc/redis/redis.conf
UNIT=redis-server
MAX_BYTES=262144

die() { echo "$1" >&2; exit "${2:-1}"; }
# Redis owns its folder and could put a symlink there, so files are only touched as Redis.
as_redis() { timeout 10 runuser -u redis -- env -i PATH=/usr/bin:/bin "$@"; }
# Into a new file first: with a full disk the old one must survive.
replace_conf() { as_redis sh -c 'umask 027; cat > "$0.proplay" && mv "$0.proplay" "$0"' "$CONF"; }
restart() {
    systemctl reset-failed "$UNIT" 2> /dev/null || true
    timeout 20 systemctl restart "$UNIT" > /dev/null 2>&1
}

# The value a file sets a directive to. The last one wins.
conf_value() { sed -nE "s/^[[:space:]]*$2[[:space:]]+\"?([^\"]*[^\"[:space:]])\"?[[:space:]]*\$/\1/Ip" "$1" | tail -n 1; }

# Asks the running Redis, with the address and password it was started with.
ask_redis() {
    local host port socket target
    port="$(conf_value "$work/old" port)"
    socket="$(conf_value "$work/old" unixsocket)"
    host="$(conf_value "$work/old" bind)"
    case " $host " in *" 127.0.0.1 "*|"  ") host=127.0.0.1 ;; *) host="${host%% *}"; host="${host#-}" ;; esac
    [ "$host" != '*' ] && [ "$host" != 0.0.0.0 ] || host=127.0.0.1
    target=(-h "$host" -p "${port:-6379}")
    [ "${port:-}" != 0 ] || target=(-s "$socket")
    REDISCLI_AUTH="$(conf_value "$work/old" requirepass)" timeout 20 runuser -u redis -- redis-cli "${target[@]}" "$@" 2> /dev/null | tr -d '\r'
}

# Redis reads either its write log or its snapshot when it starts, depending on
# "appendonly". Changing that and restarting would start it with a log that does
# not exist yet, or an old snapshot: the data would be gone. So the one it will
# read next is written first, while it is still running.
keep_data() {
    local now next info
    now="$(conf_value "$work/old" appendonly)"; next="$(conf_value "$work/new" appendonly)"
    now="${now,,}"; next="${next,,}"
    [ "${now:-no}" != "${next:-no}" ] || return 0
    if [ "$next" != yes ]; then
        [ "$(ask_redis SAVE || true)" = OK ] || die "Redis could not write a snapshot of its data first, so nothing was changed. Is it running?"
        return 0
    fi
    [ "$(ask_redis CONFIG SET appendonly yes || true)" = OK ] || die "Redis could not start its write log while running, so nothing was changed: restarting it now would lose its data. Is it running?"
    for _ in $(seq 20); do
        info="$(ask_redis INFO persistence || true)"
        if grep -qx 'aof_enabled:1' <<< "$info" && grep -qx 'aof_rewrite_in_progress:0' <<< "$info" && grep -qx 'aof_rewrite_scheduled:0' <<< "$info"; then
            grep -qx 'aof_last_bgrewrite_status:ok' <<< "$info" || die "Redis could not write its log. Nothing was changed. Is the disk full?"
            return 0
        fi
        sleep 1
    done
    die "Redis is still writing its data to the new log. Nothing is lost. Save again in a minute."
}

id -u redis > /dev/null 2>&1 && as_redis test -f "$CONF" || die "Redis is not installed on this server." 3

case "${1:-}" in
    read)
        as_redis cat "$CONF"
        ;;
    write)
        # write <sha256 of the file it was made from>, new content on stdin.
        # Exit 4: the file changed meanwhile. Exit 5: Redis refused it and the old one is back.
        [[ "${2:-}" =~ ^[0-9a-f]{64}$ ]] || die "Usage: proplay-redis write <sha256>"
        work="$(mktemp -d)"
        trap 'rm -rf "$work"' EXIT
        head -c $((MAX_BYTES + 1)) > "$work/new"
        [ -s "$work/new" ] || die "The configuration is empty."
        [ "$(stat -c %s "$work/new")" -le "$MAX_BYTES" ] || die "The configuration is too large."
        as_redis cat "$CONF" > "$work/old"
        [ "$(sha256sum < "$work/old" | cut -d' ' -f1)" = "$2" ] || die "The file was changed on the server in the meantime. Load it again and redo your change." 4
        # These load code or other files into Redis. Ones that are already there
        # may stay. Redis also accepts a directive in quotes, which would hide it.
        if { grep -avxF -f "$work/old" "$work/new" || true; } | grep -aqiE "^[[:space:]]*(loadmodule|include|enable-(debug|module)-command|enable-protected-configs|[\"'])"; then
            die "Modules, includes and protected commands can only be added on the server itself."
        fi
        keep_data
        replace_conf < "$work/new" || die "The file could not be written."
        started="$(date +%s)"
        code=0; restart || code=$?
        # Still starting after that long means it is loading a large data set.
        if [ "$code" -eq 124 ] && [ "$(systemctl is-active "$UNIT" || true)" = activating ]; then echo loading; exit 0; fi
        if [ "$code" -eq 0 ] && sleep 1 && systemctl is-active --quiet "$UNIT"; then echo running; exit 0; fi
        reason="$(journalctl -u "$UNIT" --since "@$started" -o cat --no-pager 2> /dev/null | grep -aA3 -m1 'FATAL CONFIG FILE ERROR' | tail -n +2 || true)"
        replace_conf < "$work/old"
        restart || die "Redis did not start, and not with the previous configuration either. ${reason}"
        die "${reason:-Redis did not start with this configuration. Its log on the server says why.}" 5
        ;;
    *)
        die "Usage: proplay-redis read | write <sha256>"
        ;;
esac
PROPLAY_REDIS
sudo chown root:root "$REDIS_HELPER"
sudo chmod 0755 "$REDIS_HELPER"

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
Cmnd_Alias PROPLAY_USERS = $USERS_HELPER
Cmnd_Alias PROPLAY_REDIS = $REDIS_HELPER

$AGENT_USER ALL=(root) NOPASSWD: PROPLAY_SYSTEMCTL, PROPLAY_NGINX, PROPLAY_CERTBOT, PROPLAY_APT, PROPLAY_MISC, PROPLAY_DOCKER, PROPLAY_USERS, PROPLAY_REDIS
"

TMP_SUDOERS="$(mktemp)"
echo "$SUDOERS_CONTENT" > "$TMP_SUDOERS"
if sudo visudo -c -f "$TMP_SUDOERS" > /dev/null 2>&1; then
    sudo cp "$TMP_SUDOERS" "$SUDOERS_FILE"
    sudo chmod 0440 "$SUDOERS_FILE"
    echo "✅ Scoped sudoers rules installed at $SUDOERS_FILE"
    # Rules of a user the agent ran as before. They define the same aliases, which
    # makes every sudo print errors, and that user no longer needs them.
    for old in /etc/sudoers.d/proplay-*; do
        if [ "$old" != "$SUDOERS_FILE" ] && sudo grep -qxF "# Managed by Proplay agent install.sh — do not edit by hand." "$old" 2> /dev/null; then
            sudo rm -f "$old"
        fi
    done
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

# SSH login alerts follow sshd in the system journal. The group only allows
# reading it, and a server without the group simply cannot turn the alerts on.
if getent group systemd-journal > /dev/null 2>&1; then
    echo "📖 Letting '$AGENT_USER' read the system journal..."
    sudo usermod -aG systemd-journal "$AGENT_USER"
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
