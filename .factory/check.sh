#!/usr/bin/env bash
# The gate. The factory runs the default branch's copy of this file after every
# build, on a runner with a read-only token and none of this repo's secrets.
# Mirrors .github/workflows/web.yml: lint, typecheck, test, rules, build.
# Not here: npm audit (network-dependent), e2e and Lighthouse (they stay in web.yml).
set -euo pipefail
export CI=true

(
  cd apps/web
  npx eslint . --ext .ts,.tsx,.cjs,.js --max-warnings=0
  npx prettier --check "src/**/*.{ts,tsx,css,json}" "rules/**/*.ts" "*.{ts,cjs,json}"
  npm run tsc
  npm test
  npm run build
)

# The session service (the rebuild's server side, docs/designs/2026-12-23-rebuild-session-object.md).
# Its model test is the proof that a member is never lost, so it gates too. Mirrors
# .github/workflows/session.yml. It needs no account, secret or network: workerd runs locally.
(
  cd apps/session
  npm run format:check
  npm run tsc
  npm test
)

# The rebuild's client (docs/designs/2026-12-26-two-person-midpoint.md). Its tests run it
# against apps/session's own reducer. The two-browser test needs a browser: it stays in meet.yml.
(
  cd apps/meet
  npm run format:check
  npm run tsc
  npm test
  npm run build
)

# The fair point service (docs/designs/2026-12-26-fair-point-service.md). Its tests build routing
# data for a made-up town, so they need no download. The checks on Israel's data stay in
# .github/workflows/fair-point.yml.
(
  cd apps/fair-point
  .venv/bin/ruff format --check .
  .venv/bin/ruff check .
  .venv/bin/mypy
  .venv/bin/python -m pytest -q
)

# Security rules are where the participant cap and read restrictions live, so they gate too.
# Compatibility: firebase-tools 15 needs Java 21; GitHub's Ubuntu runners ship it beside the default JDK.
if [ -n "${JAVA_HOME_21_X64:-}" ]; then
  export JAVA_HOME="$JAVA_HOME_21_X64"
  export PATH="$JAVA_HOME/bin:$PATH"
fi
npx -y firebase-tools@15.29.0 emulators:exec --only database --project demo-meet-me-halfway \
  "npm --prefix apps/web run test:rules"
