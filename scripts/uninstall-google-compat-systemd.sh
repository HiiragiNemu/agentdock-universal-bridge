#!/usr/bin/env sh
# Stops and removes the agentdock-google-compat systemd service (vault & key files are preserved).
set -eu

if [ "$(id -u)" -eq 0 ]; then
  systemctl disable --now agentdock-google-compat.service 2>/dev/null || true
  rm -f /etc/systemd/system/agentdock-google-compat.service
  systemctl daemon-reload
  echo "Removed system service agentdock-google-compat.service."
else
  systemctl --user disable --now agentdock-google-compat.service 2>/dev/null || true
  rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/agentdock-google-compat.service"
  systemctl --user daemon-reload
  echo "Removed user service agentdock-google-compat.service."
fi
