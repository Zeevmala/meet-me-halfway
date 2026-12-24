#!/usr/bin/env bash
# Runs once before the agent starts. Install what the gate needs; nothing else.
set -euo pipefail
APP_DIR=apps/web   # monorepo: the folder that holds package.json, e.g. apps/web

# apps/session is the rebuild's session service; the gate runs its tests too.
for dir in "$APP_DIR" apps/session; do
  (
    cd "$dir"
    if [ -f package-lock.json ]; then
      npm ci
    else
      npm install
    fi
  )
done
