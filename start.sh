#!/usr/bin/env bash
# One-command launch: checks the dish route, then serves the observatory.
#   ./start.sh   -> http://127.0.0.1:8000 (this Mac, no token) + 127.0.0.1:8001 (token; Tailscale Serve target)
# Normally the login agent com.otniel.starlink-sky runs this; don't start a second copy.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-8000}"
DISH_IP=192.168.100.1

dim() { printf '\033[2m%s\033[0m\n' "$*"; }
ok()  { printf '\033[36m✓\033[0m %s\n' "$*"; }
bad() { printf '\033[31m✗\033[0m %s\n' "$*"; }

[ -x .venv/bin/python ] || { bad "missing .venv — run: uv venv -p python3.11 .venv && uv pip install -p .venv/bin/python -r requirements.txt"; exit 1; }
[ -f .env ] || { bad "missing .env (LAT, LON, DISH_ADDR)"; exit 1; }

route_if=$(route -n get "$DISH_IP" 2>/dev/null | awk '/interface:/{print $2}')
if [ "$route_if" = "en0" ] || networksetup -getadditionalroutes Ethernet 2>/dev/null | grep -q "$DISH_IP"; then
  ok "route to dish $DISH_IP via ${route_if:-?}"
else
  bad "no route to $DISH_IP over Ethernet (got: ${route_if:-none})"
  dim "  fix: sudo networksetup -setadditionalroutes \"Ethernet\" $DISH_IP 255.255.255.255 192.168.1.1"
fi

if ping -c 1 -t 2 "$DISH_IP" >/dev/null 2>&1; then ok "dish answers ping"; else bad "dish not answering ping (server will keep retrying)"; fi

if [ -f data/frame_calibration.json ]; then
  ok "frame calibration: $(.venv/bin/python -c "import json;d=json.load(open('data/frame_calibration.json'));m=d.get('meta',{});print(d['key'], '·', 'verified' if m.get('passed') else 'provisional', '·', m.get('median_err_deg'), 'deg')")"
else
  bad "no data/frame_calibration.json — run: .venv/bin/python calibrate_frame.py"
fi

REMOTE_PORT="${REMOTE_PORT:-8001}"
for p in "$PORT" "$REMOTE_PORT"; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then
    bad "port $p already in use (another copy running? the login agent?)"; exit 1
  fi
done
grep -q "^SKY_TOKEN=." .env && ok "remote token set" || bad "no SKY_TOKEN in .env: the tailnet port will refuse everything (scripts/make_token.py)"

ok "starting on http://127.0.0.1:$PORT (this Mac) + 127.0.0.1:$REMOTE_PORT (token, for Tailscale Serve)"
export PORT REMOTE_PORT
exec .venv/bin/python serve.py
