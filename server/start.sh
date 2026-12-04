#!/usr/bin/env bash
# Account Pool server — one-command start (Linux/macOS).
# Checks Node >= 20, installs dev dependencies + builds on first run,
# then starts the server. Configuration via env: PORT, HOST,
# ACCOUNT_POOL_DATA_DIR, ACCOUNT_POOL_KEY (see README.md).
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js >= 20 is required (node:sqlite is built in since Node 22.5 / 20 LTS backports vary — Node 22+ recommended)." >&2
  exit 1
fi
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "error: Node.js >= 20 required, found $(node -v)." >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "First run: installing dev dependencies (typescript + node types only)…"
  npm install --include=dev --no-audit --no-fund
fi

echo "Building…"
npm run build

exec node dist/index.js
