"""Build web/demo/data.json: everything the page needs for demo mode (App Review, store screenshots).

Nothing here comes from the live server or the real dish. The spot is a public park far from the real
dish; the backyard (trees, roof), the dish's choices and its history are made up; the satellites are the
public Starlink orbits, propagated to the demo spot by the same code the server uses.

    .venv/bin/python tools/make_demo.py          # ~2 minutes; rerun to refresh the orbits

The page's demo engine (web/demo.js) moves the satellites live from the elements written here. They
drift from the real sky by about 1° a day (10° after a week: still a realistic sky, just not today's), so
rerun this right before a build goes to App Review. Tonight, Trees & roof and the dish's day are shifted
to the viewer's clock.
"""
from __future__ import annotations

import json
import math
import random
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend import history as history_mod, insights, passes, radar  # noqa: E402
from backend.config import settings  # noqa: E402  (home coordinates: used only for the distance check)
from backend.orbits import OrbitEngine, _ecef_to_enu_matrix, _observer_ecef, enu_to_azel, jd_parts  # noqa: E402

DEMO = {"name": "Piedmont Park, Atlanta", "lat": 33.785, "lon": -84.373, "alt_m": 300.0}
MIN_KM_FROM_HOME = 300          # the demo spot must give nothing away about where the real dish is
OUT = ROOT / "web" / "demo" / "data.json"
N, MAX_THETA, MIN_EL = 123, 80.0, 10.0
SLOT_S, SLOT_PHASE_S = 15.0, 12.0
GEO_KEEP_OUT = 15.0             # deg: the dish never beams near the TV-satellite arc
RNG = random.Random(7)


def safe(o):
    """Numbers of 10 or more get at most 2 decimals. A latitude or longitude needs 3-4 decimals to be
    recognisable, so no number here can ever collide with the real dish's (build.sh scans for them)."""
    if isinstance(o, float):
        return round(o, 2) if abs(o) >= 10 else o
    if isinstance(o, dict):
        return {k: safe(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [safe(v) for v in o]
    return o


def leaks(text: str) -> bool:
    """The release scan in build.sh, run on the demo data: real coordinates, server host or key."""
    import re
    from urllib.parse import urlparse
    env = (ROOT / ".env").read_text()
    val = lambda k: (re.search(rf"^{k}=(\S+)", env, re.M) or [None, ""])[1]
    needles = [val("LAT")[:7], val("LON")[:7], f"{settings.lat:.3f}", f"{settings.lon:.3f}",
               urlparse(val("PUBLIC_URL")).hostname or "", val("SKY_TOKEN")]
    return any(n and n in text for n in needles)


def km_between(lat1, lon1, lat2, lon2) -> float:
    p1, p2, dl = math.radians(lat1), math.radians(lat2), math.radians(lon2 - lon1)
    return 6371.0 * math.acos(min(1.0, math.sin(p1) * math.sin(p2) + math.cos(p1) * math.cos(p2) * math.cos(dl)))


# ---- the made-up backyard: how high the trees and roof reach at each azimuth -------------------
def horizon(az: np.ndarray) -> np.ndarray:
    az = np.asarray(az, dtype=float) % 360
    def bump(c, w, h):                              # smooth hill centred at c, half-width w, height h
        d = np.abs(((az - c + 180) % 360) - 180)
        return h * np.clip(np.cos(np.minimum(d / w, 1) * math.pi / 2), 0, 1) ** 1.5
    roof = np.where((((az - 62) % 360) < 60), 23.0, 0.0)                  # house roof, east
    h = np.maximum.reduce([np.full_like(az, 12.0), bump(318, 34, 38.0),   # big oak, north-west
                           bump(212, 22, 21.0), bump(160, 10, 17.0), roof])
    return h + 1.6 * np.sin(np.radians(az) * 7) + 1.1 * np.sin(np.radians(az) * 13 + 1.0)


def grid() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Zenith-centred polar grid like the dish's map (web/demo.js uses the same formula)."""
    r, c = np.divmod(np.arange(N * N), N)
    half = (N - 1) / 2
    x, y = (c - half) / half, (half - r) / half
    rho = np.hypot(x, y)
    el = 90.0 - rho * MAX_THETA
    az = np.degrees(np.arctan2(x, y)) % 360
    return az, el, rho <= 1.0


def smooth_noise(az, el, seed):
    g = np.random.default_rng(seed)
    out = np.zeros_like(az)
    for _ in range(6):
        k, m, p = g.uniform(1, 6), g.uniform(0.05, 0.2), g.uniform(0, 6.3)
        out += np.sin(np.radians(az) * round(k) + el * m + p)
    return out / 6


def sky_map(oak_scale: float = 1.0) -> tuple[np.ndarray, np.ndarray]:
    """(snr now, all-time envelope) per cell; -1 = never seen."""
    az, el, valid = grid()
    h = 12.0 + (horizon(az) - 12.0) * oak_scale
    nz = smooth_noise(az, el, 3)
    seen_p = np.clip(0.55 + 0.35 * np.cos(np.radians(az)) + 0.25 * (el > 35) + 0.3 * nz, 0.08, 0.97)
    g = np.random.default_rng(11)
    seen = valid & (g.random(az.size) < seen_p)
    edge = el - h
    val = np.where(edge < -2, g.choice([0.0, 0.1, 0.2], az.size),
                   np.where(edge < 2, g.choice([0.2, 0.3, 0.5, 0.7], az.size), g.choice([0.9, 1.0, 1.0], az.size)))
    env = np.where(seen, val, -1).astype(np.float32)
    snr = np.where(seen & (g.random(az.size) < 0.78), env, -1).astype(np.float32)
    return snr, env


def fake_sky(env: np.ndarray, snr: np.ndarray):
    az, el, _ = grid()
    return SimpleNamespace(envelope=env, snr=snr, azel=lambda: (az, el), min_el=MIN_EL, n=N)


# ---- satellites -------------------------------------------------------------------------------
def elements(orb: OrbitEngine, t0: float) -> dict:
    """Circular-orbit elements at t0 with rates measured from SGP4 over 6 h (web/demo.js propagates them)."""
    def state(t):
        jd, fr = jd_parts(np.array([t]))
        err, r, v = orb.sats.sgp4(jd, fr)
        r, v, ok = r[:, 0], v[:, 0], err[:, 0] == 0
        h = np.cross(r, v)
        inc = np.arccos(np.clip(h[:, 2] / np.linalg.norm(h, axis=1), -1, 1))
        raan = np.arctan2(h[:, 0], -h[:, 1])
        node = np.stack([np.cos(raan), np.sin(raan), np.zeros_like(raan)], 1)
        rn = np.linalg.norm(r, axis=1)
        cu = np.sum(node * r, 1) / rn
        su = r[:, 2] / (rn * np.sin(inc))
        u = np.arctan2(su, cu)
        return inc, raan, u, rn, ok
    dt = 6 * 3600.0
    i0, o0, u0, r0, ok0 = state(t0)
    _, o1, u1, _, ok1 = state(t0 + dt)
    n_guess = np.sqrt(398600.4418 / r0 ** 3)
    du = (u1 - u0) % (2 * np.pi)
    k = np.round((n_guess * dt - du) / (2 * np.pi))
    udot = (du + 2 * np.pi * k) / dt
    odot = (((o1 - o0) + np.pi) % (2 * np.pi) - np.pi) / dt
    alt = r0 - 6378.137
    keep = ok0 & ok1 & orb.dishable & (alt > 300) & (alt < 700) & np.isfinite(u0)
    sel = np.flatnonzero(keep)
    return {"t0": round(t0, 1), "sel": sel,
            "ids": [int(orb.ids[i]) for i in sel], "names": [orb.names[i] for i in sel],
            "inc": [round(float(np.degrees(i0[i])), 2) for i in sel],
            "raan": [round(float(np.degrees(o0[i])), 2) for i in sel],
            "u": [round(float(np.degrees(u0[i])), 2) for i in sel],
            "udot": [round(float(np.degrees(udot[i])), 9) for i in sel],
            "odot": [round(float(np.degrees(odot[i]) * 86400), 5) for i in sel],
            "r": [round(float(r0[i]), 1) for i in sel]}


def check_elements(orb: OrbitEngine, el: dict, dt: float) -> float:
    """Median angle (deg, seen from the demo spot) between SGP4 and the circular model dt after t0."""
    from backend.orbits import gstime
    t = el["t0"] + dt
    sel = el["sel"]
    enu_true, _, _, ok = orb.topocentric(t, idx=sel)
    inc, raan = np.radians(el["inc"]), np.radians(el["raan"]) + np.radians(np.array(el["odot"]) / 86400) * dt
    u = np.radians(el["u"]) + np.radians(el["udot"]) * dt
    r = np.array(el["r"])
    x = r * (np.cos(raan) * np.cos(u) - np.sin(raan) * np.sin(u) * np.cos(inc))
    y = r * (np.sin(raan) * np.cos(u) + np.cos(raan) * np.sin(u) * np.cos(inc))
    z = r * np.sin(u) * np.sin(inc)
    jd, fr = jd_parts(np.array([t]))
    g = gstime(jd[0] + fr[0])
    ex, ey = math.cos(g) * x + math.sin(g) * y, -math.sin(g) * x + math.cos(g) * y
    rel = np.stack([ex, ey, z], 1) - _observer_ecef(DEMO["lat"], DEMO["lon"], DEMO["alt_m"] / 1000)
    enu = rel @ _ecef_to_enu_matrix(DEMO["lat"], DEMO["lon"]).T
    enu /= np.linalg.norm(enu, axis=1)[:, None]
    vis = ok[:, 0] & (enu_true[:, 0, 2] > 0.17)
    ang = np.degrees(np.arccos(np.clip(np.sum(enu[vis] * enu_true[vis, 0], 1), -1, 1)))
    return float(np.median(ang))


def geo_arc(lat, lon, alt_m) -> list[list[float]]:
    lons = np.radians(np.arange(-180, 180, 1.0))
    g = np.stack([42164.0 * np.cos(lons), 42164.0 * np.sin(lons), np.zeros_like(lons)], 1) - _observer_ecef(lat, lon, alt_m / 1000)
    e = g @ _ecef_to_enu_matrix(lat, lon).T
    e /= np.linalg.norm(e, axis=1)[:, None]
    az, el = enu_to_azel(e)
    return [[round(float(a), 2), round(float(b), 2)] for a, b in sorted(zip(az, el)) if b > 0]


def to_enu(az, el):
    a, e = np.radians(az), np.radians(el)
    return np.stack([np.cos(e) * np.sin(a), np.cos(e) * np.cos(a), np.sin(e)], -1)


# ---- the made-up dish: one satellite per 15 s slot ---------------------------------------------
def simulate(orb: OrbitEngine, t_end: float, hours: float, hist, geo_enu: np.ndarray):
    az_g, el_g, valid = grid()
    _, env = sky_map()
    t_start = t_end - hours * 3600
    slot0 = math.floor((t_start - SLOT_PHASE_S) / SLOT_S) + 1
    slot1 = math.floor((t_end - SLOT_PHASE_S) / SLOT_S)
    prev = None                      # (sat index, slot, start)
    ticks, events, handoffs = [], [], []
    seen_recent: dict[int, float] = {}
    for slot in range(slot0, slot1 + 1):
        ts = SLOT_PHASE_S + slot * SLOT_S
        times = np.arange(ts + 1, ts + SLOT_S, 2.0)
        times = times[times <= t_end]
        if not len(times):
            continue
        enu, rng, _, ok = orb.topocentric(times[0])
        e = enu[:, 0]
        az, el = enu_to_azel(e)
        clear = el > horizon(az) + 4
        geo_far = np.degrees(np.arccos(np.clip((e @ geo_enu.T).max(1), -1, 1))) > GEO_KEEP_OUT
        cand = np.flatnonzero(ok[:, 0] & orb.dishable & (el > 30) & clear & geo_far)
        locked = len(cand) > 0 and RNG.random() > 0.08
        i = None
        if locked:
            score = el[cand] + 12 * np.cos(np.radians(az[cand])) + np.array([RNG.random() * 14 for _ in cand])
            i = int(cand[int(np.argmax(score))])
            if prev and prev[0] != i and prev[1] == slot - 1:
                handoffs.append((round(ts + 1.0, 2), int(orb.ids[prev[0]]), orb.names[prev[0]], round(SLOT_S - 1 - RNG.random(), 1),
                                 round(0.4 + RNG.random() * 0.9, 2), int(orb.ids[i]), orb.names[i]))
            p_enu, _, _, _ = orb.topocentric(times, idx=[i])
            baz, bel = enu_to_azel(p_enu[0])
            err = round(0.35 + RNG.random() * 1.0, 2)
            for t, a, b in zip(times, baz, bel):
                sq = 1.0 if RNG.random() > 0.12 else round(0.86 + RNG.random() * 0.12, 2)
                fade = round(max(0.0, 1.0 - sq) * 0.08, 3)      # clear weather
                ticks.append((round(float(t), 2), sq, round(float(a), 2), round(float(b), 2), fade, round(fade * math.sin(math.radians(b)), 3), int(orb.ids[i]), err))
                if RNG.random() < 0.22:                  # a map cell the dish just wrote (changed cells only)
                    rho = (90 - b) / MAX_THETA
                    half = (N - 1) / 2
                    cc, rr = round(half + rho * math.sin(math.radians(a)) * half), round(half - rho * math.cos(math.radians(a)) * half)
                    idx = int(rr * N + cc)
                    if 0 <= idx < N * N and valid[idx] and t - seen_recent.get(idx, 0) > 600:
                        seen_recent[idx] = t
                        events.append((round(float(t), 2), idx, float(max(env[idx], 0.9)), round(float(az_g[idx]), 2), round(float(el_g[idx]), 2)))
            prev = (i, slot, ts)
        else:
            for t in times:
                ticks.append((round(float(t), 2), 1.0, None, None, None, None, None, None))
            prev = None
    with hist.lock:
        hist.db.executemany("INSERT OR REPLACE INTO ticks VALUES (?,?,?,?,?,?,?,?)", ticks)
        hist.db.executemany("INSERT INTO events VALUES (?,?,?,?,?)", [e for e in events if e[0] >= t_end - 6 * 3600])
        hist.db.executemany("INSERT OR REPLACE INTO handoffs VALUES (?,?,?,?,?,?,?)", handoffs)
        hist.db.commit()
    return len(ticks), len(handoffs)


def main() -> None:
    far = km_between(settings.lat, settings.lon, DEMO["lat"], DEMO["lon"])
    print("demo spot is more than", MIN_KM_FROM_HOME, "km from the real dish:", "yes" if far >= MIN_KM_FROM_HOME else "NO")
    if far < MIN_KM_FROM_HOME:
        sys.exit(2)
    t_end = time.time()
    orb = OrbitEngine(DEMO["lat"], DEMO["lon"], DEMO["alt_m"])
    orb.load(refresh=False)
    els = elements(orb, t_end)
    for dt in (600, 86400, 7 * 86400):
        print(f"circular model vs SGP4 after {dt / 3600:g} h: median {check_elements(orb, els, dt):.2f}°")

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        insights.DAILY_FILE = tmp / "daily.jsonl"           # never the real files
        hist = history_mod.History(tmp / "history.db")
        geo = geo_arc(DEMO["lat"], DEMO["lon"], DEMO["alt_m"])
        geo_enu = to_enu(np.array([g[0] for g in geo]), np.array([g[1] for g in geo]))
        n_ticks, n_hand = simulate(orb, t_end, 24, hist, geo_enu)
        print(f"simulated dish: {n_ticks} ticks, {n_hand} switches over 24 h")

        # Trees & roof: two weeks of daily summaries while the oak slowly fills in
        rows = []
        for days_ago in range(14, 0, -1):
            snr_d, env_d = sky_map(oak_scale=1.0 - 0.012 * days_ago)
            s = insights.summary(fake_sky(env_d, snr_d), with_bits=True)
            day = time.time() - days_ago * 86400
            s["t"], s["date"] = round(day), time.strftime("%Y-%m-%d", time.localtime(day))
            rows.append(json.dumps(s))
        insights.DAILY_FILE.write_text("\n".join(rows) + "\n")
        snr, env = sky_map()
        sky = fake_sky(env, snr)
        skyline = insights.skyline(sky)
        az_g, el_g, _ = grid()
        obs = np.flatnonzero(env >= 0)
        skymap = {"t": t_end, "cells": [[int(i), round(float(snr[i]), 2), round(float(env[i]), 2),
                                         round(float(az_g[i]), 2), round(float(el_g[i]), 2)] for i in obs]}
        names = dict(zip(orb.ids.tolist(), orb.names))
        fingerprint = insights.fingerprint(hist, names, 24, max_points=9000)
        history = hist.query(360)
        hist.db.close()

    tonight = passes.predict(orb, t0=t_end, hours=48)
    print(f"tonight: {len(tonight['events'])} events, {len(tonight['faint'])} faint over 48 h")
    for e in tonight["events"] + tonight["faint"]:
        e.pop("idx", None)

    data = {
        "version": 1, "made_at": round(t_end, 1), "spot": DEMO["name"],
        "meta": {"lat": DEMO["lat"], "lon": DEMO["lon"], "min_el": MIN_EL, "geo_arc": geo,
                 "radar": radar.tile_grid(DEMO["lat"], DEMO["lon"], 10),
                 "frame": {"key": "demo", "rot": 0, "flip": False, "radial": "linear", "quat": False,
                           "meta": {"passed": True, "median_err_deg": 0.9}, "calibrated": True},
                 "grid": N, "demo": True},
        "grid": {"n": N, "max_theta": MAX_THETA},
        "elements": {k: v for k, v in els.items() if k != "sel"},
        "skymap": skymap, "skyline": skyline, "fingerprint": fingerprint, "history": history, "tonight": tonight,
        "alerts": {"prefs": {"offline": True, "train": True, "skyline": True, "rain": False},
                   "push": {"key_present": True, "key_id_known": True, "team_known": True, "devices": 1, "demo": True},
                   "log": [
                       {"t": round(t_end - 3 * 86400 - 5400), "kind": "skyline", "title": "More sky blocked",
                        "body": "More of your sky is blocked than a week ago, mostly to the north-west. Trees growing?", "pushed": True},
                       {"t": round(t_end - 86400 - 7300), "kind": "offline", "title": "Dish stopped answering",
                        "body": "No reply from the dish for 5 minutes. Power or cable?", "pushed": True},
                       {"t": round(t_end - 86400 - 6900), "kind": "offline", "title": "Dish is back",
                        "body": "Answering again after 7 minutes.", "pushed": True},
                       {"t": round(t_end - 9 * 3600), "kind": "train", "title": "Launch train in 20 minutes",
                        "body": "A fresh string of Starlink satellites crosses from the south-west, up to 61°. Look up!", "pushed": True}]},
    }
    text = json.dumps(safe(data), separators=(",", ":"))
    print("real coordinates, server host or key in the demo data:", "FOUND, not written" if leaks(text) else "none")
    if leaks(text):
        sys.exit(3)
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_text(text)
    print(f"wrote {OUT.relative_to(ROOT)}: {OUT.stat().st_size / 1e6:.2f} MB, {len(els['ids'])} satellites")


if __name__ == "__main__":
    main()
