#!/bin/sh
set -eu

mkdir -p /app/data /app/models

if [ "$(id -u)" = "0" ]; then
  # Keep the data/model volumes writable by the unprivileged app user (101).
  chown -R 101:101 /app/data /app/models 2>/dev/null || true
fi

run_as_app() {
  if [ "$(id -u)" = "0" ]; then
    gosu 101:101 "$@"
  else
    "$@"
  fi
}

mode="${AUTO_DOWNLOAD_MODELS:-all}"

case "$mode" in
  false|0|off|no)
    echo "[entrypoint] AUTO_DOWNLOAD_MODELS=$mode; skipping model download"
    ;;
  fast)
    echo "[entrypoint] checking/downloading the fast model from GitHub..."
    run_as_app node scripts/download-models.mjs --profile fast --source github --out /app/models \
      || run_as_app node scripts/download-models.mjs --profile fast --source huggingface --out /app/models \
      || exit 1
    ;;
  *)
    echo "[entrypoint] checking/downloading models from GitHub..."
    run_as_app node scripts/download-models.mjs --profile all --source github --out /app/models \
      || run_as_app node scripts/download-models.mjs --profile all --source huggingface --out /app/models \
      || exit 1
    ;;
esac

exec gosu 101:101 "$@"
