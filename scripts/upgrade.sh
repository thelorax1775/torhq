#!/usr/bin/env bash
set -euo pipefail
APP_DIR="/srv/torhq/app"
ENV_FILE="${TORHQ_ENV_FILE:-/etc/torhq/torhq.env}"
cd "${APP_DIR}"

"${APP_DIR}/scripts/backup.sh" >/dev/null || true

if [[ -d .git ]]; then
  if ! git diff --quiet || ! git diff --cached --quiet; then
    echo "error: ${APP_DIR} has uncommitted changes:" >&2
    git status --short >&2
    echo >&2
    echo "Commit them, or discard them with 'git reset --hard @' (after taking a" >&2
    echo "copy), then re-run this script." >&2
    exit 1
  fi
  git pull --ff-only
fi

npm ci --include=dev
npm run build

if [[ -r "${ENV_FILE}" ]]; then
  set -a
  # shellcheck source=/dev/null
  . "${ENV_FILE}"
  set +a
else
  echo "warning: ${ENV_FILE} not readable — migrations will use the ambient environment" >&2
fi
npm run migrate --workspace server

chown -R torhq:torhq /srv/torhq
"${APP_DIR}/scripts/install-updater.sh"
systemctl restart torhq
echo "Upgrade complete. journalctl -u torhq -f"
