#!/bin/bash
# Proplay Agent Installation Script

set -e

echo "🚀 Installing Proplay Agent..."

TOKEN=""
CONTROL_PLANE=""
GIT_TOKEN=""
ENCRYPTION_KEY=""
AGENT_USER="$USER" # Default to current user

# Parse arguments
while [[ "$#" -gt 0 ]]; do
    case $1 in
        --token) TOKEN="$2"; shift ;;
        --control-plane) CONTROL_PLANE="$2"; shift ;;
        --git-token) GIT_TOKEN="$2"; shift ;;
        --encryption-key) ENCRYPTION_KEY="$2"; shift ;;
        --user) AGENT_USER="$2"; shift ;;
        *) echo "Unknown parameter passed: $1"; exit 1 ;;
    esac
    shift
done

if [ -z "$TOKEN" ] || [ -z "$CONTROL_PLANE" ]; then
    echo "❌ Missing required arguments: --token or --control-plane"
    exit 1
fi

# Create user if it doesn't exist
if ! id -u "$AGENT_USER" >/dev/null 2>&1; then
    echo "👤 Creating user '$AGENT_USER'..."
    sudo useradd -m -s /bin/bash "$AGENT_USER"
    sudo usermod -aG sudo "$AGENT_USER"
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

SUDOERS_FILE="/etc/sudoers.d/proplay-$AGENT_USER"
SUDOERS_CONTENT="# Managed by Proplay agent install.sh — do not edit by hand.
Cmnd_Alias PROPLAY_SYSTEMCTL = $SYSTEMCTL_BIN start *, $SYSTEMCTL_BIN stop *, $SYSTEMCTL_BIN restart *, $SYSTEMCTL_BIN reload *, $SYSTEMCTL_BIN enable *, $SYSTEMCTL_BIN disable *, $SYSTEMCTL_BIN daemon-reload, $SYSTEMCTL_BIN show *
Cmnd_Alias PROPLAY_NGINX = $NGINX_BIN -t, $MV_BIN * /etc/nginx/sites-enabled/*, $MV_BIN * /etc/nginx/sites-available/*, $RM_BIN -f /etc/nginx/sites-enabled/*, $RM_BIN /etc/nginx/sites-enabled/*, $RM_BIN -f /etc/nginx/sites-available/*, $LN_BIN -sf /etc/nginx/sites-available/* /etc/nginx/sites-enabled/*
Cmnd_Alias PROPLAY_CERTBOT = $CERTBOT_BIN *
Cmnd_Alias PROPLAY_APT = $APT_GET_BIN update, $APT_GET_BIN update -y, $APT_GET_BIN upgrade -y, $APT_GET_BIN install -y *
Cmnd_Alias PROPLAY_MISC = $SHUTDOWN_BIN -r +0, $UFW_BIN status verbose, $FUSER_BIN /var/lib/dpkg/lock-frontend

$AGENT_USER ALL=(root) NOPASSWD: PROPLAY_SYSTEMCTL, PROPLAY_NGINX, PROPLAY_CERTBOT, PROPLAY_APT, PROPLAY_MISC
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

echo "📦 Setting up environment..."

# 1. Install Node.js 22.x if not installed
if ! command -v node > /dev/null 2>&1; then
    echo "⚙️ Installing Node.js..."
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y nodejs
fi

# 2. Setup Directory and Download Agent
echo "📂 Downloading Agent..."
sudo mkdir -p /opt/proplay-agent
sudo chown -R $AGENT_USER:$AGENT_USER /opt/proplay-agent
cd /opt/proplay-agent

# Clean up any existing content
rm -rf .git * .env .gitignore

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
cat <<EOF > .env
CONTROL_PLANE_URL=$CONTROL_PLANE
AGENT_TOKEN=$TOKEN
ENCRYPTION_KEY=$ENCRYPTION_KEY
EOF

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
After=network.target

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
