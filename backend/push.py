"""Apple push notifications (APNs) straight from this Mac to the Sky Dome app on your iPhone.

Setup (you do this; the key is never read aloud, printed or committed):
  1. developer.apple.com → Certificates, IDs & Profiles → Keys → +, tick "Apple Push Notifications
     service (APNs)", download AuthKey_<KEYID>.p8 (Apple lets you download it once).
  2. Move it into ~/projects/starlink-sky/secrets/ (gitignored, folder is owner-only) and chmod 600.
  3. Restart the server. The key ID comes from the file name; the team ID from APNS_TEAM_ID in .env
     or, if that is unset, from SKY_TEAM in ios/local.env.

The app registers its device token over the tailnet (token-gated port only). The bundle ID it
sends is the push topic, so it never has to live in this repo. Payloads carry no coordinates.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time

import httpx
import jwt

from .config import DATA, ROOT

SECRETS = ROOT / "secrets"
DEVICES_FILE = DATA / "push_devices.json"
HOSTS = {"production": "https://api.push.apple.com", "sandbox": "https://api.sandbox.push.apple.com"}
TOKEN_RE = re.compile(r"^[0-9a-f]{64,200}$")
TOPIC_RE = re.compile(r"^[A-Za-z0-9.-]{3,155}\.skydome$")


def _key_file():
    path = os.environ.get("APNS_KEY_FILE")
    if path:
        return ROOT / path if not os.path.isabs(path) else path
    found = sorted(SECRETS.glob("AuthKey_*.p8"))
    return found[0] if found else None


def _key_id(kf) -> str:
    if os.environ.get("APNS_KEY_ID"):
        return os.environ["APNS_KEY_ID"]
    m = re.search(r"AuthKey_(\w+)\.p8$", str(kf or ""))
    return m.group(1) if m else ""


def _team_id() -> str:
    team = os.environ.get("APNS_TEAM_ID", "")
    if team:
        return team
    local = ROOT / "ios" / "local.env"
    if local.exists():
        m = re.search(r"^SKY_TEAM=(\w+)", local.read_text(), re.M)
        if m:
            return m.group(1)
    return ""


class Push:
    def __init__(self):
        self.lock = threading.Lock()
        self.devices: dict[str, dict] = {}
        if DEVICES_FILE.exists():
            try:
                self.devices = json.loads(DEVICES_FILE.read_text())
            except Exception:
                self.devices = {}
        self._jwt = ("", 0.0)
        self._client: httpx.Client | None = None

    # ---- configuration -------------------------------------------------------------------
    def config(self) -> dict:
        """Yes/no facts only (safe to show on the page)."""
        kf = _key_file()
        return {"key_present": bool(kf and os.path.exists(kf)), "key_id_known": bool(_key_id(kf)),
                "team_known": bool(_team_id()), "devices": len(self.devices)}

    @property
    def ready(self) -> bool:
        c = self.config()
        return c["key_present"] and c["key_id_known"] and c["team_known"]

    def _bearer(self) -> str:
        tok, made = self._jwt
        if tok and time.time() - made < 45 * 60:                 # Apple: refresh between 20 and 60 min
            return tok
        kf = _key_file()
        key_id = _key_id(kf)
        with open(kf, "rb") as f:
            key = f.read()
        tok = jwt.encode({"iss": _team_id(), "iat": int(time.time())}, key, algorithm="ES256", headers={"kid": key_id})
        self._jwt = (tok, time.time())
        return tok

    # ---- devices -------------------------------------------------------------------------
    def _save(self) -> None:
        tmp = DEVICES_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.devices, indent=1))
        os.chmod(tmp, 0o600)
        tmp.replace(DEVICES_FILE)

    def register(self, token: str, topic: str, env: str) -> None:
        token = token.lower().strip()
        if not TOKEN_RE.match(token) or not TOPIC_RE.match(topic) or env not in HOSTS:
            raise ValueError("bad registration")
        with self.lock:
            old = self.devices.get(token, {})
            self.devices[token] = {"topic": topic, "env": old.get("env_confirmed") or env, "env_confirmed": old.get("env_confirmed"),
                                   "registered": old.get("registered", time.time()), "seen": time.time()}
            self._save()

    def unregister(self, token: str) -> None:
        with self.lock:
            if self.devices.pop(token.lower().strip(), None) is not None:
                self._save()

    # ---- sending -------------------------------------------------------------------------
    def send(self, kind: str, title: str, body: str, collapse: str | None = None, expires: float | None = None) -> dict:
        """Push to every registered device. Blocking (call from a thread). Which kinds are on is decided
        by the caller (alerts.py), not per device: one person, one or two phones."""
        out = {"sent": 0, "failed": 0, "errors": []}
        if not self.ready:
            out["errors"].append("not configured")
            return out
        payload = json.dumps({"aps": {"alert": {"title": title, "body": body}, "sound": "default",
                                      "thread-id": kind}, "kind": kind}).encode()
        if self._client is None:
            self._client = httpx.Client(http2=True, timeout=15)
        for token, dev in list(self.devices.items()):
            envs = [dev["env"]] + ([e for e in HOSTS if e != dev["env"]] if not dev.get("env_confirmed") else [])
            for env in envs:
                headers = {"authorization": f"bearer {self._bearer()}", "apns-topic": dev["topic"],
                           "apns-push-type": "alert", "apns-priority": "10",
                           "apns-expiration": str(int(expires or time.time() + 3600))}   # Apple drops it if the phone is off until then
                if collapse:
                    headers["apns-collapse-id"] = collapse[:64]
                try:
                    r = self._client.post(f"{HOSTS[env]}/3/device/{token}", content=payload, headers=headers)
                except httpx.HTTPError as exc:
                    out["errors"].append(type(exc).__name__)
                    out["failed"] += 1
                    break
                if r.status_code == 200:
                    with self.lock:
                        if token in self.devices:
                            self.devices[token].update(env=env, env_confirmed=env, last_push=time.time())
                            self._save()
                    out["sent"] += 1
                    break
                reason = _reason(r)
                if r.status_code == 400 and reason == "BadDeviceToken" and env != envs[-1]:
                    continue                                    # token is from the other environment
                if r.status_code == 410 or reason in ("Unregistered", "BadDeviceToken"):
                    self.unregister(token)
                out["failed"] += 1
                out["errors"].append(f"{r.status_code} {reason}")
                break
        return out


def _reason(r: httpx.Response) -> str:
    try:
        return r.json().get("reason", "")
    except Exception:
        return ""
