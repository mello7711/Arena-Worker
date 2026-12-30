#!/usr/bin/env bash
set -e
cd -- "$(dirname -- "$0")"
export DATA_DIR="${DATA_DIR:-$HOME/.arena-bridge}"
mkdir -p -- "$DATA_DIR"
printf '==> arena-bridge (local) | DATA_DIR=%s\n' "$DATA_DIR"
exec node src/index.mjs
