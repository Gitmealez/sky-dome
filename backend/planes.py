"""Airplanes over the dish, from a USB ADS-B receiver on this Mac (1090 MHz, optionally 978 MHz UAT).

Any decoder that writes the standard `aircraft.json` works (readsb, dump1090-fa, dump1090-mutability, tar1090's
feed): point PLANES_SOURCE at the file or at its http URL. With PLANES_SOURCE unset we look in the usual places:
data/adsb/aircraft.json, then http://127.0.0.1:8080/data/aircraft.json.

Nothing leaves this Mac: the receiver only listens, and we never ask an online service where planes are.

Each plane goes to the page as direction and distance from the dish (no coordinates), plus where it will be in
LEAD_S seconds at its current speed and track, so the dome can glide it between frames.

Kinds, from what the transponder itself says (no aircraft database needed):
  mil    military: readsb's database flag, or a US military ICAO address (AE0000-AFFFFF block)
  anon   anonymous: no ICAO address of its own ("~" addresses: TIS-B/ADS-R relays, non-ICAO ADS-B), or readsb's
         privacy flags (PIA rotating address, LADD blocked) - the ones flight-tracking websites hide or can't name
  plane  everything else
Planes with the transponder switched off, and many ultralights and drones, send nothing at all: no ADS-B
receiver can see them, only radar.
"""
from __future__ import annotations

import json
import math
import os
import time
import urllib.request
from pathlib import Path

from .config import DATA

LEAD_S = 15.0              # the page glides each plane toward where it will be in this many seconds
MAX_AGE_S = 30.0           # drop positions older than this
MIN_EL = -0.5              # just over the horizon (refraction and a tall antenna see a little past 0)
WGS_A, WGS_E2 = 6378137.0, 6.69437999014e-3
FT = 0.3048
DEFAULT_SOURCES = [str(DATA / "adsb" / "aircraft.json"), "http://127.0.0.1:8080/data/aircraft.json"]


def _ecef(lat, lon, h):
    la, lo = math.radians(lat), math.radians(lon)
    n = WGS_A / math.sqrt(1 - WGS_E2 * math.sin(la) ** 2)
    return ((n + h) * math.cos(la) * math.cos(lo), (n + h) * math.cos(la) * math.sin(lo), (n * (1 - WGS_E2) + h) * math.sin(la))


def _dest(lat, lon, brg_deg, dist_m):
    """Point dist_m along bearing brg_deg from lat/lon (sphere: plenty for 15 s of flight)."""
    r, d, b = 6371000.0, dist_m / 6371000.0, math.radians(brg_deg)
    la, lo = math.radians(lat), math.radians(lon)
    la2 = math.asin(math.sin(la) * math.cos(d) + math.cos(la) * math.sin(d) * math.cos(b))
    lo2 = lo + math.atan2(math.sin(b) * math.sin(d) * math.cos(la), math.cos(d) - math.sin(la) * math.sin(la2))
    return math.degrees(la2), math.degrees(lo2)


def kind_of(a: dict) -> str:
    hexid = str(a.get("hex", "")).lower()
    flags = int(a.get("dbFlags") or 0)
    if flags & 1:
        return "mil"
    if hexid.startswith("~") or str(a.get("type", "")).endswith("_other") or flags & 12:
        return "anon"
    try:
        if 0xAE0000 <= int(hexid, 16) <= 0xAFFFFF:
            return "mil"
    except ValueError:
        pass
    return "plane"


def source_of(a: dict) -> str:
    t = str(a.get("type", "adsb_icao"))
    if t.startswith("mlat"):
        return "mlat"         # position worked out from several receivers' timing
    if t.startswith("tisb"):
        return "tisb"         # FAA radar target re-broadcast (often a plane without ADS-B)
    if t.startswith("adsr") or t.startswith("uat"):
        return "uat"          # 978 MHz (small private planes in the US)
    if t.startswith("mode_s"):
        return "modes"        # transponder heard, no position
    return "adsb"


class Planes:
    def __init__(self, lat: float, lon: float, alt_m: float, source: str = ""):
        self.lat, self.lon, self.alt_m = lat, lon, alt_m
        self.sources = [source] if source else DEFAULT_SOURCES
        self.source: str | None = None        # the one that answered last
        self.state = "none"                   # none: no receiver found | ok | quiet: receiver but no planes
        self.planes: list = []
        self.count_all = 0                    # everything heard, with or without a position
        self.read_t = 0.0
        self.fail_until = 0.0
        o = _ecef(lat, lon, alt_m)
        la, lo = math.radians(lat), math.radians(lon)
        self._o = o
        self._m = ((-math.sin(lo), math.cos(lo), 0.0),
                   (-math.sin(la) * math.cos(lo), -math.sin(la) * math.sin(lo), math.cos(la)),
                   (math.cos(la) * math.cos(lo), math.cos(la) * math.sin(lo), math.sin(la)))

    def azel(self, lat, lon, h):
        p = _ecef(lat, lon, h)
        d = (p[0] - self._o[0], p[1] - self._o[1], p[2] - self._o[2])
        e, n, u = (sum(r[i] * d[i] for i in range(3)) for r in self._m)
        rng = math.sqrt(e * e + n * n + u * u)
        return (math.degrees(math.atan2(e, n)) % 360, math.degrees(math.asin(u / rng)) if rng else 90.0, rng)

    def _fetch(self, src: str) -> dict:
        if src.startswith("http"):
            with urllib.request.urlopen(src, timeout=0.6) as r:   # a decoder on this Mac only (127.0.0.1)
                return json.loads(r.read())
        p = Path(src)
        if time.time() - p.stat().st_mtime > 60:
            raise OSError("stale aircraft.json")                   # decoder stopped writing
        return json.loads(p.read_text())

    def read(self, now: float | None = None) -> None:
        """Refresh from the decoder (call about once a second; backs off when there is no receiver)."""
        now = now or time.time()
        if now < self.fail_until or now - self.read_t < 0.9:
            return
        for src in ([self.source] if self.source else []) + [s for s in self.sources if s != self.source]:
            try:
                data = self._fetch(src)
                break
            except Exception:
                continue
        else:
            self.source, self.state, self.planes, self.count_all = None, "none", [], 0
            self.fail_until = now + 10
            return
        self.source, self.read_t = src, now
        ac = data.get("aircraft", [])
        self.count_all = len(ac)
        self.planes = [p for p in (self._one(a, now) for a in ac) if p]
        self.planes.sort(key=lambda p: p[6])               # nearest first
        self.state = "ok" if self.planes else "quiet"

    def _one(self, a: dict, now: float):
        lat, lon = a.get("lat"), a.get("lon")
        if lat is None or lon is None or a.get("seen_pos", 0) > MAX_AGE_S:
            return None
        alt = a.get("alt_geom") if isinstance(a.get("alt_geom"), (int, float)) else a.get("alt_baro")
        if not isinstance(alt, (int, float)):
            return None                                      # "ground": parked or taxiing, not in your sky
        h = alt * FT
        # where it is now (catch up from seen_pos) and LEAD_S later, at its speed, track and climb rate
        gs = (a.get("gs") or 0) * 0.514444
        trk = a.get("track") if a.get("track") is not None else a.get("true_heading")
        vr = (a.get("geom_rate") or a.get("baro_rate") or 0) * FT / 60
        age = min(float(a.get("seen_pos", 0) or 0), MAX_AGE_S)
        if trk is not None and gs:
            lat, lon = _dest(lat, lon, trk, gs * age)
            lat2, lon2 = _dest(lat, lon, trk, gs * LEAD_S)
        else:
            lat2, lon2 = lat, lon
        az, el, rng = self.azel(lat, lon, h + vr * age)
        if el < MIN_EL:
            return None
        az2, el2, _ = self.azel(lat2, lon2, h + vr * (age + LEAD_S))
        call = (a.get("flight") or "").strip()
        return [str(a.get("hex", "")).lower(), call, round(az, 2), round(el, 2), round(az2, 2), round(el2, 2),
                round(rng / 1000, 1), int(round(alt, -1)), int(round(a.get("gs") or 0)), kind_of(a),
                str(a.get("category") or ""), source_of(a), a.get("squawk") or "",
                int(round(trk)) if trk is not None else None, int(round((vr * 60 / FT) / 100) * 100)]

    def status(self) -> dict:
        return {"state": self.state, "count": len(self.planes), "heard": self.count_all}


# Order of the fields the page receives (one short list per plane, once a second).
FIELDS = ["hex", "call", "az", "el", "az2", "el2", "dist_km", "alt_ft", "gs_kt", "kind", "cat", "src", "squawk", "track", "vrate_fpm"]


def from_env(lat: float, lon: float, alt_m: float) -> Planes:
    return Planes(lat, lon, alt_m, os.environ.get("PLANES_SOURCE", "").strip())
