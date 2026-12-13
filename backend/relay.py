"""Optional public feed for the app's live demo ("Try the demo" showing a real dish).

Off unless .env sets both RELAY_URL and RELAY_KEY. When on, the Mac pushes a tiny, fixed set of
fields outbound to a relay (relay/worker.js); nothing new listens on this machine. What leaves:

- the area: LAT/LON rounded to 0.1 degree (about 10 km), never the exact spot
- whether the dish is online, its signal quality, which satellite it is on and since when
- when the Mac isn't sure which satellite, the number of the one nearest the beam (no direction)
- the last few satellite switches (times and satellite numbers)
- every few hours, the public constellation elements (the same orbits anyone can download)

What never leaves: coordinates, beam or dish pointing, the trees and roof map, airplanes, alerts,
dish serial or software, network details. The demo computes the sky itself for the rounded area.
"""
from __future__ import annotations

import json
import math
import os
import threading
import time
import urllib.request

PUSH_EVERY_S = 15.0        # at least this often, and soon after the satellite changes
MIN_GAP_S = 5.0            # never more often than this (the guess can flip between frames)
ELEMENTS_EVERY_S = 6 * 3600


def area(lat: float, lon: float) -> dict:
    return {"lat": round(lat, 1), "lon": round(lon, 1)}


def guess(beam, visible: list | None, max_deg: float = 4.0) -> int | None:
    """The satellite nearest the beam direction, by number only (the direction itself never leaves)."""
    if not beam or not visible:
        return None
    a0, e0 = math.radians(beam[0]), math.radians(beam[1])
    v0 = (math.cos(e0) * math.sin(a0), math.cos(e0) * math.cos(a0), math.sin(e0))
    best, best_d = None, max_deg
    for s in visible:
        a, e = math.radians(s["az"]), math.radians(s["el"])
        dot = v0[0] * math.cos(e) * math.sin(a) + v0[1] * math.cos(e) * math.cos(a) + v0[2] * math.sin(e)
        d = math.degrees(math.acos(max(-1.0, min(1.0, dot))))
        if d < best_d:
            best, best_d = int(s["norad_id"]), d
    return best


def payload(t: float, lat: float, lon: float, online: bool, sq, lock: dict | None, handoffs: list,
            guess_id: int | None = None) -> dict:
    """Build the public feed from named fields only; never forward a frame or status as-is."""
    return {
        "v": 1, "t": round(t, 1), "area": area(lat, lon), "online": bool(online),
        "sq": round(float(sq), 2) if isinstance(sq, (int, float)) else None,
        "lock": {"id": int(lock["norad_id"]), "since": round(float(lock["since"]), 1)}
        if lock and lock.get("norad_id") is not None and lock.get("since") is not None else None,
        "guess": int(guess_id) if guess_id is not None and not lock else None,
        "switches": [{"t": round(float(h["t"]), 1), "from": int(h["from_id"]), "to": int(h["to_id"])}
                     for h in (handoffs or [])[-4:]
                     if h.get("from_id") is not None and h.get("to_id") is not None and h.get("t") is not None],
    }


class Relay:
    def __init__(self, url: str, key: str, lat: float, lon: float):
        self.url, self.key, self.lat, self.lon = url.rstrip("/"), key, lat, lon
        self.last_push = 0.0
        self.last_lock = None
        self.last_elements = 0.0
        self.busy = False
        self.state = {"pushes": 0, "errors": 0, "last_error": None, "last_ok": None}

    def _send(self, path: str, body: bytes, gz: bool = False) -> None:
        req = urllib.request.Request(self.url + path, data=body, method="PUT")
        req.add_header("Authorization", "Bearer " + self.key)
        req.add_header("Content-Type", "application/json")
        req.add_header("User-Agent", "SkyDome-Mac/1.0")   # Cloudflare refuses the default urllib agent (error 1010)
        if gz:
            req.add_header("Content-Encoding", "gzip")
        with urllib.request.urlopen(req, timeout=10) as r:
            r.read()

    def _run(self, jobs: list) -> None:
        try:
            for path, body, gz in jobs:
                self._send(path, body, gz)
            self.state["pushes"] += 1
            self.state["last_ok"] = time.time()
            self.state["last_error"] = None
        except Exception as e:                       # the dome never waits on the relay
            self.state["errors"] += 1
            self.state["last_error"] = type(e).__name__
        finally:
            self.busy = False

    def feed(self, t: float, online: bool, sq, lock: dict | None, handoffs: list, elements_gz: bytes | None,
             beam=None, visible: list | None = None) -> None:
        """Called once per frame; pushes in the background when due."""
        g = None if lock else guess(beam, visible)
        lock_id = ("L", lock.get("norad_id")) if lock else ("G", g)
        since = t - self.last_push
        due = since >= PUSH_EVERY_S or (lock_id != self.last_lock and since >= MIN_GAP_S)
        if not due or self.busy:
            return
        jobs = [("/v1/live", json.dumps(payload(t, self.lat, self.lon, online, sq, lock, handoffs, g),
                                        separators=(",", ":")).encode(), False)]
        if elements_gz and t - self.last_elements >= ELEMENTS_EVERY_S:
            jobs.append(("/v1/elements", elements_gz, True))
            self.last_elements = t
        self.last_push, self.last_lock, self.busy = t, lock_id, True
        threading.Thread(target=self._run, args=(jobs,), daemon=True).start()

    def status(self) -> dict:
        return {"on": True, **self.state}


def from_env(lat: float, lon: float) -> Relay | None:
    url, key = os.environ.get("RELAY_URL", "").strip(), os.environ.get("RELAY_KEY", "").strip()
    if not url or not key or not (url.startswith("https://") or url.startswith("http://127.0.0.1:")):
        return None
    return Relay(url, key, lat, lon)
