#!/usr/bin/env python3
"""Create SKY_TOKEN in .env (the key the iPhone app uses) without ever printing it.

  .venv/bin/python scripts/make_token.py            create it if missing
  .venv/bin/python scripts/make_token.py --rotate   replace it (re-pair the phone afterwards)
"""
import pathlib
import re
import secrets
import sys

env = pathlib.Path(__file__).resolve().parent.parent / ".env"
text = env.read_text()
have = re.search(r"^SKY_TOKEN=\S+", text, re.M) is not None
if have and "--rotate" not in sys.argv:
    print("SKY_TOKEN already set (use --rotate to replace it)")
    sys.exit(0)
line = f"SKY_TOKEN={secrets.token_urlsafe(32)}"
if re.search(r"^SKY_TOKEN=", text, re.M):         # also fills the empty line from .env.example
    text = re.sub(r"^SKY_TOKEN=.*$", line, text, count=1, flags=re.M)
else:
    text = text.rstrip("\n") + "\n\n# Key for the remote (tailnet) listener; pair the phone from the Mac page's settings\n" + line + "\n"
env.write_text(text)
print("SKY_TOKEN rotated" if have else "SKY_TOKEN created")
