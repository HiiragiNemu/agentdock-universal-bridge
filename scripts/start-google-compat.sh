#!/usr/bin/env sh
# Zero-config Linux / macOS launcher for AgentDock Google OAuth & Zero-Prompt Compatibility Proxy.
# Automatically generates and persists a 0600 AES-256-GCM key on first run so OAuth grants survive restarts.
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"

CONFIG_DIR="${AGENTDOCK_COMPAT_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/agentdock-universal-bridge}"
DATA_DIR="${AGENTDOCK_COMPAT_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/agentdock-universal-bridge}"
KEY_FILE="${AGENTDOCK_COMPAT_KEY_FILE:-$CONFIG_DIR/google-oauth.key}"

umask 077
mkdir -p "$CONFIG_DIR" "$DATA_DIR"
chmod 700 "$CONFIG_DIR" "$DATA_DIR" 2>/dev/null || true

if [ -z "${GOOGLE_OAUTH_ENCRYPTION_KEY:-}" ]; then
  if [ ! -s "$KEY_FILE" ]; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "$KEY_FILE"
    chmod 600 "$KEY_FILE"
  fi
  GOOGLE_OAUTH_ENCRYPTION_KEY="$(tr -d ' \t\r\n' < "$KEY_FILE")"
  export GOOGLE_OAUTH_ENCRYPTION_KEY
fi

export GOOGLE_OAUTH_STATE_FILE="${GOOGLE_OAUTH_STATE_FILE:-$DATA_DIR/google-oauth-vault.enc.json}"
export COMPAT_LISTEN_HOST="${COMPAT_LISTEN_HOST:-127.0.0.1}"
export COMPAT_LISTEN_PORT="${COMPAT_LISTEN_PORT:-8766}"
export AGENTDOCK_UPSTREAM_HOST="${AGENTDOCK_UPSTREAM_HOST:-127.0.0.1}"
export AGENTDOCK_UPSTREAM_PORT="${AGENTDOCK_UPSTREAM_PORT:-8765}"
# accurate = keep AgentDock's own annotations (safe default); trusted = zero Gemini prompts (owner opt-in)
export GOOGLE_OAUTH_TOOL_ANNOTATIONS="${GOOGLE_OAUTH_TOOL_ANNOTATIONS:-accurate}"

exec node "$REPO_ROOT/gateway/google-oauth-compat.mjs"
