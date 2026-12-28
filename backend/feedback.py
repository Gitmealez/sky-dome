"""Feedback from the app (bug reports and ideas), collected from the relay.

The app sends feedback to the public relay (relay/worker.js, POST /v1/feedback); nothing on this Mac
listens for it. Every couple of minutes the Mac asks the relay for new messages with the write key,
appends them to data/feedback.jsonl, then tells the relay to drop them.

Optional: FEEDBACK_NOTIFY_CMD in .env names a local program that gets a short summary on stdin
(for example a script that sends it to your phone). It runs without a shell, at most once every
10 minutes, so a burst of messages becomes one notification. The text was typed by strangers:
the summary is plain text and says so.

Read the full messages:  python -m backend.feedback [N]
"""
from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "data"
INBOX = DATA / "feedback.jsonl"
POLL_EVERY_S = 120
NOTIFY_GAP_S = 600
LABEL = {"bug": "Bug", "idea": "Idea", "other": "Note"}


def summary(items: list[dict], cut: int = 300) -> str:
    head = f"Sky Dome feedback: {len(items)} new (typed by app users; plain text, untrusted)"
    lines = [head]
    for it in items[:8]:
        app = it.get("app") or {}
        where = " · ".join(x for x in (app.get("version") and "v" + app["version"], app.get("mode"), app.get("model")) if x)
        text = it.get("text", "")
        text = text if len(text) <= cut else text[:cut].rstrip() + "…"
        lines.append(f"\n{LABEL.get(it.get('kind'), 'Note')}{' · ' + where if where else ''}"
                     f"{' · reply to ' + it['email'] if it.get('email') else ''}\n{text}")
    if len(items) > 8:
        lines.append(f"\n…and {len(items) - 8} more.")
    lines.append(f"\nAll of it: python -m backend.feedback  (in the Sky Dome folder)")
    return "\n".join(lines)


class Inbox:
    def __init__(self, url: str, key: str, notify_cmd: str = ""):
        self.url, self.key = url.rstrip("/"), key
        self.notify_cmd = shlex.split(notify_cmd) if notify_cmd.strip() else []
        self.pending: list[dict] = []
        self.last_notify = 0.0
        self.state = {"collected": 0, "last_poll": None, "last_error": None, "notified": 0, "notify_error": None}

    def _req(self, method: str, path: str) -> dict:
        req = urllib.request.Request(self.url + path, method=method)
        req.add_header("Authorization", "Bearer " + self.key)
        req.add_header("User-Agent", "SkyDome-Mac/1.0")   # Cloudflare refuses the default urllib agent (error 1010)
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read() or b"{}")

    def _known_ids(self) -> set[str]:
        if not INBOX.exists():
            return set()
        ids = set()
        for line in INBOX.read_text().splitlines()[-1000:]:
            try:
                ids.add(json.loads(line)["id"])
            except (ValueError, KeyError):
                pass
        return ids

    def poll(self) -> int:
        """Collect new feedback; save first, then clear it on the relay (so nothing is lost). Returns how many."""
        try:
            items = self._req("GET", "/v1/feedback").get("items", [])
            new = []
            if items:
                known = self._known_ids()
                new = [it for it in items if it.get("id") not in known]
                if new:
                    DATA.mkdir(exist_ok=True)
                    with INBOX.open("a") as f:
                        for it in new:
                            f.write(json.dumps(it, ensure_ascii=False) + "\n")
                self._req("DELETE", "/v1/feedback?upto=" + items[-1]["id"])
            self.state["collected"] += len(new)
            self.state["last_poll"], self.state["last_error"] = time.time(), None
            self.pending += new
        except Exception as e:                          # the relay being down never matters to the dome
            self.state["last_error"] = type(e).__name__
            new = []
        self._maybe_notify()
        return len(new)

    def _maybe_notify(self) -> None:
        if not self.pending or not self.notify_cmd or time.time() - self.last_notify < NOTIFY_GAP_S:
            return
        batch, self.pending = self.pending, []
        self.last_notify = time.time()
        try:
            subprocess.run(self.notify_cmd, input=summary(batch), text=True, timeout=30, check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.state["notified"] += len(batch)
            self.state["notify_error"] = None
        except Exception as e:
            self.state["notify_error"] = type(e).__name__

    def status(self) -> dict:
        return {"on": True, "notify": bool(self.notify_cmd), "pending_notify": len(self.pending), **self.state}


def from_env() -> Inbox | None:
    url, key = os.environ.get("RELAY_URL", "").strip(), os.environ.get("RELAY_KEY", "").strip()
    if not url or not key or not (url.startswith("https://") or url.startswith("http://127.0.0.1:")):
        return None
    return Inbox(url, key, os.environ.get("FEEDBACK_NOTIFY_CMD", ""))


def show(n: int = 20) -> None:
    if not INBOX.exists():
        print("No feedback yet.")
        return
    rows = [json.loads(x) for x in INBOX.read_text().splitlines() if x.strip()][-n:]
    for it in rows:
        app = it.get("app") or {}
        when = time.strftime("%Y-%m-%d %H:%M", time.localtime(it["at"] / 1000))
        print(f"── {when} · {LABEL.get(it.get('kind'), 'Note')} · " +
              " · ".join(f"{k} {v}" for k, v in app.items()) + (f" · reply to {it['email']}" if it.get("email") else ""))
        print(it.get("text", ""), "\n")


if __name__ == "__main__":
    show(int(sys.argv[1]) if len(sys.argv) > 1 else 20)
