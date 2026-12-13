#!/bin/sh
# Pair a Simulator the way the phone pairs: opens the skydome:// link built from the project's .env.
# The key is read here and handed to simctl; it is never printed.   sh ios/pair-simulator.sh <device-udid>
set -eu
dev="${1:?device udid}"
here="$(cd "$(dirname "$0")" && pwd)"
link="$("$here/../.venv/bin/python" - "$here/../.env" <<'PY'
import re, sys, pathlib
from urllib.parse import urlencode
env = pathlib.Path(sys.argv[1]).read_text()
get = lambda k: re.search(rf"^{k}=(\S+)", env, re.M).group(1)
print("skydome://pair?" + urlencode({"url": get("PUBLIC_URL"), "token": get("SKY_TOKEN")}))
PY
)"
xcrun simctl openurl "$dev" "$link"
echo "opened the pairing link on $dev"
