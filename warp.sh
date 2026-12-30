#!/usr/bin/env bash
# warp.sh — start a free Cloudflare WARP SOCKS5 proxy via wireproxy.
#
# Usage (Linux / Git Bash):
#   bash warp.sh
#   ARENA_AGENT_PROXY=socks5://127.0.0.1:40000 node src/index.mjs
#
# Environment:
#   WARP_DIR    install/config directory (default: $HOME/.warp)
#   SOCKS_PORT  local SOCKS5 port        (default: 40000)
#
# Idempotent: an installed wireproxy binary and an existing wireproxy.conf
# are reused as-is; an already-listening proxy is not started twice.
# Registration itself lives in bin/warp-setup.mjs (pure Node); this script
# only fetches the wireproxy binary, asks that helper for a config when one
# is missing, launches the proxy in the background and reports the exit IP.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WARP_DIR="${WARP_DIR:-$HOME/.warp}"
SOCKS_PORT="${SOCKS_PORT:-40000}"
WIREPROXY_URL="https://github.com/pufferffish/wireproxy/releases/download/v1.0.9/wireproxy_linux_amd64.tar.gz"

mkdir -p "$WARP_DIR"

# 1. wireproxy binary -------------------------------------------------------
if [ ! -x "$WARP_DIR/wireproxy" ]; then
  echo "==> downloading wireproxy"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$WIREPROXY_URL" -o "$WARP_DIR/wp.tgz"
  elif command -v wget >/dev/null 2>&1; then
    wget -O "$WARP_DIR/wp.tgz" "$WIREPROXY_URL"
  else
    echo "ERROR: need curl or wget to download wireproxy" >&2
    exit 1
  fi
  tar -xzf "$WARP_DIR/wp.tgz" -C "$WARP_DIR"
  rm -f "$WARP_DIR/wp.tgz"
  chmod +x "$WARP_DIR/wireproxy"
fi

# 2. WARP account config ----------------------------------------------------
if [ ! -f "$WARP_DIR/wireproxy.conf" ]; then
  echo "==> registering free Cloudflare WARP account"
  (cd "$SCRIPT_DIR" && node bin/warp-setup.mjs --out "$WARP_DIR/wireproxy.conf" --port "$SOCKS_PORT")
fi

# 3. launch (unless something already listens on the SOCKS port) -----------
listening() {
  ss -tln 2>/dev/null | grep -q "127.0.0.1:$SOCKS_PORT"
}

if ! listening; then
  echo "==> starting wireproxy on 127.0.0.1:$SOCKS_PORT"
  (cd "$WARP_DIR" && nohup ./wireproxy -c wireproxy.conf >wireproxy.log 2>&1 &)
fi

# Readiness: poll up to 16 times (15 one-second sleeps between checks).
ready=""
for i in $(seq 1 16); do
  if listening; then
    ready=1
    break
  fi
  if [ "$i" -lt 16 ]; then
    sleep 1
  fi
done

if [ -z "$ready" ]; then
  echo "ERROR: wireproxy did not start; last log lines:" >&2
  tail -n 20 "$WARP_DIR/wireproxy.log" >&2 || true
  exit 1
fi

echo "SOCKS5 listening on 127.0.0.1:$SOCKS_PORT"

# 4. exit-IP check (best effort: a listening proxy stays usable without it) -
exit_ip="$(curl -s --max-time 10 --socks5-hostname "127.0.0.1:$SOCKS_PORT" https://api.ipify.org 2>/dev/null || true)"
if [ -z "$exit_ip" ]; then
  echo "WARN: could not reach the internet through WARP yet" >&2
  exit_ip="unknown"
fi
echo "WARP exit IP: $exit_ip"
echo "ARENA_AGENT_PROXY=socks5://127.0.0.1:$SOCKS_PORT"
