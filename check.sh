#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

if ! command -v shellcheck >/dev/null 2>&1; then
  echo "check.sh: shellcheck not found (apt install shellcheck)" >&2
  exit 2
fi
if [ ! -d node_modules ]; then
  echo "check.sh: node_modules missing; run 'npm ci' first" >&2
  exit 2
fi

step() { printf '\n==> %s\n' "$*"; }

step "shellcheck"
shellcheck --version | sed -n 2p
shellcheck -S warning scripts/*.sh deploy/updater/torhq-update

step "typecheck"
npm run typecheck

step "tests"
npm test

step "build"
npm run build

printf '\ncheck.sh: all checks passed\n'
