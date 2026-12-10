#!/usr/bin/env sh
# Installs agentdock-google-compat as a systemd user service (or system service when run as root).
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
START_SH="$SCRIPT_DIR/start-google-compat.sh"
chmod +x "$START_SH"

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: node (>=20) was not found in PATH." >&2
  exit 1
fi
NODE_DIR="$(dirname "$NODE_BIN")"

if [ "$(id -u)" -eq 0 ]; then
  UNIT_DIR="/etc/systemd/system"
  UNIT_FILE="$UNIT_DIR/agentdock-google-compat.service"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=AgentDock Google OAuth & Zero-Prompt Compatibility Proxy
After=network.target agentdock.service

[Service]
Type=simple
Environment=HOME=/root
Environment=AGENTDOCK_COMPAT_CONFIG_DIR=/etc/agentdock-universal-bridge
Environment=AGENTDOCK_COMPAT_DATA_DIR=/var/lib/agentdock-universal-bridge
Environment=PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
ExecStart=/bin/sh "$START_SH"
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now agentdock-google-compat.service
  systemctl status agentdock-google-compat.service --no-pager
else
  UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  UNIT_FILE="$UNIT_DIR/agentdock-google-compat.service"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=AgentDock Google OAuth & Zero-Prompt Compatibility Proxy
After=network.target

[Service]
Type=simple
Environment=PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
ExecStart=/bin/sh "$START_SH"
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now agentdock-google-compat.service
  systemctl --user status agentdock-google-compat.service --no-pager
fi

echo ""
echo "Installed and started agentdock-google-compat on 127.0.0.1:8766 -> 127.0.0.1:8765."
