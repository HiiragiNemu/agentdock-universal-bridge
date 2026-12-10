#!/usr/bin/env sh
# Launch Gemini Web or Google AI Studio as a standalone Chromium App window
# (preserves your installed AgentDock Universal Bridge MV3 extension on Linux & macOS).
#
# Usage:
#   ./scripts/launch-web-app.sh gemini
#   ./scripts/launch-web-app.sh aistudio
set -eu

TARGET="${1:-gemini}"
case "$TARGET" in
  gemini)
    URL="https://gemini.google.com/app"
    ;;
  aistudio|ai-studio|studio)
    URL="https://aistudio.google.com/prompts/new_chat"
    ;;
  -h|--help)
    echo "Usage: $0 [gemini|aistudio]"
    exit 0
    ;;
  *)
    echo "Unknown target: $TARGET (expected 'gemini' or 'aistudio')" >&2
    exit 1
    ;;
esac

if [ "$(uname -s)" = "Darwin" ]; then
  for app in \
    "/Applications/Google Chrome.app" \
    "/Applications/Brave Browser.app" \
    "/Applications/Microsoft Edge.app" \
    "/Applications/Chromium.app"; do
    if [ -d "$app" ]; then
      exec open -na "$app" --args --app="$URL"
    fi
  done
  echo "Error: Chrome / Brave / Edge / Chromium not found in /Applications." >&2
  exit 1
fi

BROWSER=""
for bin in google-chrome google-chrome-stable chromium chromium-browser brave-browser microsoft-edge microsoft-edge-stable; do
  if command -v "$bin" >/dev/null 2>&1; then
    BROWSER="$(command -v "$bin")"
    break
  fi
done

if [ -z "$BROWSER" ]; then
  echo "Error: Chrome / Chromium / Brave / Edge not found in PATH." >&2
  exit 1
fi

nohup "$BROWSER" --app="$URL" >/dev/null 2>&1 &
echo "Launched $URL in standalone app window via $BROWSER."
