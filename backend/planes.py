"""Airplanes and helicopters over the dish, from a USB ADS-B receiver on this Mac (1090 MHz, optionally
978 MHz UAT), or, if you switch it on, from a free online feed.

Any decoder that writes the standard `aircraft.json` works (readsb, dump1090-fa, dump1090-mutability, tar1090's
feed): point PLANES_SOURCE at the file or at its http URL. With PLANES_SOURCE unset we look in the usual places:
data/adsb/aircraft.json, then http://127.0.0.1:8080/data/aircraft.json.

With a receiver nothing leaves this Mac: it only listens.

PLANES_ONLINE=1 in .env (off by default) asks adsb.fi (https://adsb.fi, free for personal, non-commercial use)
which aircraft are around when no receiver is answering. What leaves the Mac: the dish's area rounded to 0.1
degree (about 10 km) and a radius, never the exact spot; directions are worked out here. It asks every
ONLINE_EVERY_S while a page is open, or every ONLINE_IDLE_S for the "circling overhead" alert, else not at all.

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
import threading
import time
import urllib.request
from pathlib import Path

from .config import DATA

LEAD_S = 15.0              # the page glides each plane toward where it will be in this many seconds
MAX_AGE_S = 30.0           # drop positions older than this
MIN_EL = -0.5              # just over the horizon (refraction and a tall antenna see a little past 0)
WGS_A, WGS_E2 = 6378137.0, 6.69437999014e-3
FT = 0.3048
ONLINE_URL = "https://opendata.adsb.fi/api/v3/lat/{lat}/lon/{lon}/dist/{nm}"
ONLINE_NM = 40             # radius asked for; the area is rounded, so it reaches a little past what you'd see
ONLINE_EVERY_S = 5.0       # their limit is 1 request a second
ONLINE_IDLE_S = 15.0
ONLINE_KEEP_S = 45.0       # after this long without an answer the last one is too old to show
ABOVE_KM = 5.0             # "above me": within this ground distance of the dish
CIRCLE_DEG = 540.0         # one and a half turns while above you
LOITER_S = 360.0           # or a helicopter staying above you this long
# ICAO type codes of common helicopters, for the ones that don't send category A7
HELIS = set("""R22 R44 R66 EC20 EC25 EC30 EC35 EC45 EC55 EC75 AS32 AS50 AS55 AS65 A109 A119 A139 A149 A169 A189 B06 B06T
B105 B212 B222 B230 B407 B412 B427 B429 B430 B47G B505 BK17 EN28 EN48 EXPL G2CA H160 H269 H47 H500 H53 H53S H60 H64
LYNX MD52 MD60 MI8 MI24 NH90 PUMA S55 S61 S64 S70 S76 S92 UH1 UH1Y ALO2 ALO3 GAZL TIGR V22 B609""".split())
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


def is_heli(a: dict) -> bool:
    return a.get("category") == "A7" or str(a.get("t") or "").upper() in HELIS


def hidden_why(a: dict) -> str:
    """Why an aircraft counts as unidentified/hidden: "ladd" asked trackers to hide it, "pia" uses a rotating
    privacy address, "noid" sends no address of its own."""
    flags = int(a.get("dbFlags") or 0)
    return "pia" if flags & 4 else "ladd" if flags & 8 else "noid" if kind_of(a) == "anon" else ""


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


class Online:
    """The optional online feed. Fetches in the background, so a slow answer never holds up the dome."""
    def __init__(self, lat: float, lon: float):
        self.url = ONLINE_URL.format(lat=round(lat, 1), lon=round(lon, 1), nm=ONLINE_NM)   # rounded: ~10 km
        self.data: dict | None = None
        self.got = 0.0
        self.tried = 0.0
        self.wait = 0.0                       # back-off after an error
        self.error: str | None = None
        self.busy = False

    def tick(self, now: float, every: float | None) -> None:
        if every is None or self.busy or now - self.tried < max(every, self.wait):
            return
        self.tried, self.busy = now, True
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self) -> None:
        try:
            req = urllib.request.Request(self.url, headers={"User-Agent": "SkyDome/1.0"})
            with urllib.request.urlopen(req, timeout=10) as r:
                d = json.loads(r.read())
            self.data, self.got = {"aircraft": d.get("ac") or d.get("aircraft") or []}, time.time()
            self.wait, self.error = 0.0, None
        except Exception as e:                # the class name only: the address holds the rounded area
            self.wait, self.error = min(300.0, max(15.0, self.wait * 2)), type(e).__name__
        finally:
            self.busy = False


class Planes:
    def __init__(self, lat: float, lon: float, alt_m: float, source: str = "", online: bool = False):
        self.lat, self.lon, self.alt_m = lat, lon, alt_m
        self.online = Online(lat, lon) if online else None
        self.watch: dict[str, dict] = {}      # hex -> how long and how far around it has turned above you
        self.circling: list[dict] = []        # overhead right now and going round (alerts reads this)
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

    def read(self, now: float | None = None, viewers: bool = False, alert: bool = False) -> None:
        """Refresh from the decoder (call about once a second; backs off when there is no receiver), else
        from the online feed when that is on and someone is looking (or the overhead alert is on)."""
        now = now or time.time()
        if now >= self.fail_until and now - self.read_t < 0.9:
            return
        if now >= self.fail_until and self._read_local(now):
            self._watch(now)
            return
        o = self.online
        if not o:
            return
        o.tick(now, ONLINE_EVERY_S if viewers else ONLINE_IDLE_S if alert else None)
        if o.data and now - o.got < ONLINE_KEEP_S:
            self._take(o.data, now, max(0.0, now - o.got))
            self._watch(now)
        else:
            self.planes, self.count_all, self.circling = [], 0, []
            self.state = "offline" if o.error else "waiting"

    def _read_local(self, now: float) -> bool:
        for src in ([self.source] if self.source else []) + [s for s in self.sources if s != self.source]:
            try:
                data = self._fetch(src)
                break
            except Exception:
                continue
        else:
            self.source, self.state, self.planes, self.count_all = None, "none", [], 0
            self.fail_until = now + 10
            return False
        self.source, self.read_t = src, now
        self._take(data, now, 0.0)
        return True

    def _take(self, data: dict, now: float, extra_age: float) -> None:
        ac = data.get("aircraft", [])
        self.count_all = len(ac)
        self.planes = [p for p in (self._one(a, extra_age) for a in ac) if p]
        self.planes.sort(key=lambda p: p[6])               # nearest first
        self.state = "ok" if self.planes else "quiet"

    def _watch(self, now: float) -> None:
        """Notice aircraft going round above you: 1.5 turns, or a helicopter that stays LOITER_S."""
        here = {}
        for p in self.planes:
            r = dict(zip(FIELDS, p))
            if r["ground_km"] > ABOVE_KM:
                continue
            w = self.watch.get(r["hex"]) or {"since": now, "turn": 0.0, "track": r["track"]}
            if r["track"] is not None and w["track"] is not None:
                w["turn"] += (r["track"] - w["track"] + 180) % 360 - 180      # signed: weaving cancels out
            if r["track"] is not None:
                w["track"] = r["track"]
            w["seen"] = now
            w["row"] = r
            here[r["hex"]] = w
        # a wide circle leaves the edge for a moment: keep its count for two minutes
        for k, w in self.watch.items():
            if k not in here and now - w["seen"] < 120:
                here[k] = w
        self.watch = here
        self.circling = [w["row"] | {"mins": round((now - w["since"]) / 60), "turns": round(abs(w["turn"]) / 360, 1)}
                         for w in here.values() if w["seen"] == now
                         and (abs(w["turn"]) >= CIRCLE_DEG or (w["row"]["heli"] and now - w["since"] >= LOITER_S))]

    def _one(self, a: dict, extra_age: float = 0.0):
        lat, lon = a.get("lat"), a.get("lon")
        if lat is None or lon is None or (a.get("seen_pos") or 0) > MAX_AGE_S:
            return None
        alt = a.get("alt_geom") if isinstance(a.get("alt_geom"), (int, float)) else a.get("alt_baro")
        if not isinstance(alt, (int, float)):
            return None                                      # "ground": parked or taxiing, not in your sky
        h = alt * FT
        # where it is now (catch up from seen_pos) and LEAD_S later, at its speed, track and climb rate
        gs = (a.get("gs") or 0) * 0.514444
        trk = a.get("track") if a.get("track") is not None else a.get("true_heading")
        vr = (a.get("geom_rate") or a.get("baro_rate") or 0) * FT / 60
        age = min(float(a.get("seen_pos", 0) or 0) + extra_age, MAX_AGE_S)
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
        why = hidden_why(a)
        return [str(a.get("hex", "")).lower(), call, round(az, 2), round(el, 2), round(az2, 2), round(el2, 2),
                round(rng / 1000, 1), int(round(alt, -1)), int(round(a.get("gs") or 0)), kind_of(a),
                str(a.get("category") or ""), source_of(a), a.get("squawk") or "",
                int(round(trk)) if trk is not None else None, int(round((vr * 60 / FT) / 100) * 100),
                round(rng * math.cos(math.radians(el)) / 1000, 1), 1 if is_heli(a) else 0,
                str(a.get("r") or "")[:12], str(a.get("desc") or a.get("t") or "")[:48],
                "" if why else str(a.get("ownOp") or "")[:48], why]     # an owner who asked to be hidden stays hidden

    def status(self) -> dict:
        d = {"state": self.state, "count": len(self.planes), "heard": self.count_all, "above_km": ABOVE_KM,
             "online": bool(self.online), "via": "receiver" if self.source else "adsb.fi" if self.online else None}
        if self.online and self.online.error:
            d["error"] = self.online.error
        return d


# Order of the fields the page receives (one short list per plane, once a second).
FIELDS = ["hex", "call", "az", "el", "az2", "el2", "dist_km", "alt_ft", "gs_kt", "kind", "cat", "src", "squawk", "track", "vrate_fpm",
          "ground_km", "heli", "reg", "model", "owner", "why"]


def from_env(lat: float, lon: float, alt_m: float) -> Planes:
    return Planes(lat, lon, alt_m, os.environ.get("PLANES_SOURCE", "").strip(),
                  online=os.environ.get("PLANES_ONLINE", "0").strip() == "1")
