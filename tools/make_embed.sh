#!/bin/sh
# Make dist/sky-dome-embed/: the web page in demo mode, to drop into another website as a folder.
#
#   sh tools/make_embed.sh        then embed <folder>/?embed=1 in an iframe
#
# Stops if anything in it could give away the real dish, the server or the key (read from .env, never printed),
# or if a file still points at another website for code.
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
out="$repo/dist/sky-dome-embed"
rm -rf "$out"; mkdir -p "$out"
cp -R "$repo/web/." "$out/"
cp "$repo/LICENSE" "$out/LICENSE.txt"
find "$out" -name .DS_Store -delete
"$repo/.venv/bin/python" - "$repo/.env" "$out" <<'PY' || { rm -rf "$out"; echo "STOP: the embed folder failed a check"; exit 1; }
import pathlib, re, sys
from urllib.parse import urlparse
env, out = pathlib.Path(sys.argv[1]).read_text(), pathlib.Path(sys.argv[2])
val = lambda k: (re.search(rf"^{k}=(\S+)", env, re.M) or [None, ""])[1]
needles = [n for n in (urlparse(val("PUBLIC_URL")).hostname, val("SKY_TOKEN"), val("LAT")[:7], val("LON")[:7], "192.168.100.1") if n]
for f in out.rglob("*"):
    if not f.is_file(): continue
    raw = f.read_bytes()
    if any(n.encode() in raw for n in needles): sys.exit(f"private value in {f.name}")
    if f.suffix in (".html", ".js", ".css") and re.search(rb"cdn\.jsdelivr|unpkg\.com|(?:src|href)=\"/[^/]", raw): sys.exit(f"outside or absolute path in {f.name}")
PY
echo "made $out ($(du -sh "$out" | cut -f1 | tr -d ' '))"
