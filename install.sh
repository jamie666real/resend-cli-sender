#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this installer as root: sudo ./install.sh" >&2
  exit 1
fi

for command in node npm docker systemctl; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "Missing required command: $command. Install Node.js 22+, Docker Engine, and systemd first." >&2
    exit 1
  fi
done

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 22 )); then
  echo "Node.js 22 or newer is required (found $(node --version))." >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
SOURCE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/eggpanel"
DATA_DIR="/var/lib/eggpanel"
ENV_FILE="/etc/eggpanel.env"

install -d -m 0755 "$INSTALL_DIR"
install -d -m 0700 "$DATA_DIR"
cp "$SOURCE_DIR/package.json" "$SOURCE_DIR/tsconfig.json" "$INSTALL_DIR/"
if [[ -f "$SOURCE_DIR/package-lock.json" ]]; then
  cp "$SOURCE_DIR/package-lock.json" "$INSTALL_DIR/"
fi
cp -R "$SOURCE_DIR/src" "$SOURCE_DIR/public" "$INSTALL_DIR/"

cd "$INSTALL_DIR"
npm ci
npm run build

if [[ ! -f "$ENV_FILE" ]]; then
  PANEL_PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("base64url"))')"
  umask 077
  printf 'PANEL_PASSWORD=%s\nPANEL_DATA_DIR=%s\n' "$PANEL_PASSWORD" "$DATA_DIR" > "$ENV_FILE"
  chmod 0600 "$ENV_FILE"
  echo "Generated administrator password: $PANEL_PASSWORD"
  echo "Save this password now. It is also stored in $ENV_FILE."
else
  echo "Keeping existing panel credentials in $ENV_FILE."
fi

cat > /etc/systemd/system/eggpanel.service <<UNIT
[Unit]
Description=EggPanel game server control panel
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/eggpanel
EnvironmentFile=/etc/eggpanel.env
Environment=PORT=3000
ExecStart=$NODE_BIN /opt/eggpanel/dist/server.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=/var/lib/eggpanel

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now eggpanel.service

echo "EggPanel is running on port 3000."
echo "Open http://<this-machine's-IP>:3000 and allow TCP port 3000 through your firewall."
