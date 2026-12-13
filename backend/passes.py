"""'See it tonight': predict when Starlink satellites are sunlit over a dark sky at the dish.

A satellite can be seen with the eye only when it is above the horizon, lit by the Sun, and the
observer's sky is dark (Sun below -6°). Operational Starlinks are faint (roughly magnitude 5-7:
binoculars, or a very dark sky). Freshly launched ones still climbing to their orbit fly low,
often in a string ("train"), and can be bright; their orbits are also the least certain, so
times can be minutes off. Everything is computed locally: no coordinates leave this Mac.
"""
from __future__ import annotations

import math
import time

import numpy as np
from sgp4.api import SatrecArray
from sgp4.propagation import gstime

from .orbits import jd_parts

R_SHADOW_KM = 6371.0 + 50.0      # Earth + a little atmosphere: grazing light is too dim to matter
TRAIN_SPREAD_DEG = 4.0           # a string: each satellite within this far of the next along the orbit (~1 min)
TRAIN_GAP_S = 240                # members of one string crossing your sky within this of each other
LOW_SINGLE_KM = 330.0            # a lone satellite below the lowest working shell: flying low (coming down or just launched)
MIN_EL = 10.0
DARK_SUN_EL = -6.0
STEP_S = 30
COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]


def compass(az: float) -> str:
    return COMPASS[int(((az % 360) + 22.5) // 45) % 8]


def sun_eci(unix_ts: np.ndarray) -> np.ndarray:
    """Unit vector to the Sun, mean equator of date (≈ TEME to ~0.01°). Astronomical Almanac formula."""
    jd = unix_ts / 86400.0 + 2440587.5
    n = jd - 2451545.0
    L = np.radians((280.460 + 0.9856474 * n) % 360)
    g = np.radians((357.528 + 0.9856003 * n) % 360)
    lam = L + np.radians(1.915) * np.sin(g) + np.radians(0.020) * np.sin(2 * g)
    eps = np.radians(23.439 - 0.0000004 * n)
    return np.stack([np.cos(lam), np.cos(eps) * np.sin(lam), np.sin(eps) * np.sin(lam)], axis=-1)


def _eci_to_ecef(v: np.ndarray, unix_ts: np.ndarray) -> np.ndarray:
    jd, fr = jd_parts(unix_ts)
    g = np.array([gstime(a + b) for a, b in zip(jd, fr)])
    c, s = np.cos(g), np.sin(g)
    return np.stack([c * v[..., 0] + s * v[..., 1], -s * v[..., 0] + c * v[..., 1], v[..., 2]], axis=-1)


def sun_elevation(orb, unix_ts: np.ndarray) -> np.ndarray:
    ecef = _eci_to_ecef(sun_eci(unix_ts), unix_ts)
    enu = ecef @ orb.enu_m.T
    return np.degrees(np.arcsin(np.clip(enu[..., 2], -1, 1)))


def _crossings(ts, el, level, rising):
    out = []
    for i in range(1, len(ts)):
        a, b = el[i - 1] - level, el[i] - level
        if (a < 0 <= b) if rising else (a >= 0 > b):
            out.append(float(ts[i - 1] + (ts[i] - ts[i - 1]) * (-a / (b - a))))
    return out


def predict(orb, t0: float | None = None, hours: float = 24) -> dict:
    t0 = time.time() if t0 is None else t0
    started = time.time()
    grid = np.arange(t0, t0 + hours * 3600, 60.0)
    sun_el = sun_elevation(orb, grid)
    twilight = {"sunset": _crossings(grid, sun_el, -0.833, False), "sunrise": _crossings(grid, sun_el, -0.833, True),
                "dark_from": _crossings(grid, sun_el, DARK_SUN_EL, False), "dark_until": _crossings(grid, sun_el, DARK_SUN_EL, True)}
    # Only times when the sky is dark AND low satellites can still catch sunlight.
    fine = np.arange(t0, t0 + hours * 3600, float(STEP_S))
    fsun = sun_elevation(orb, fine)
    ts = fine[(fsun <= DARK_SUN_EL) & (fsun >= -30.0)]
    if orb.sats is None or not len(ts):
        return {"computed_at": started, "from": t0, "hours": hours, "twilight": twilight, "events": [], "faint": [], "stats": {}}

    S = orb.count
    vis = np.zeros((S, len(ts)), dtype=bool)
    el_all = np.full((S, len(ts)), -90.0, dtype=np.float32)
    az_all = np.zeros((S, len(ts)), dtype=np.float32)
    alt_all = np.zeros((S, len(ts)), dtype=np.float32)
    rng_all = np.zeros((S, len(ts)), dtype=np.float32)
    for c0 in range(0, len(ts), 40):                    # chunks keep memory modest
        tc = ts[c0:c0 + 40]
        jd, fr = jd_parts(tc)
        err, r, _ = orb.sats.sgp4(jd, fr)                # (S,T,3) TEME km
        sun = sun_eci(tc)[None, :, :]
        d = np.sum(r * sun, axis=-1)
        perp = np.linalg.norm(r - d[..., None] * sun, axis=-1)
        lit = (d > 0) | (perp > R_SHADOW_KM)
        ecef = _eci_to_ecef(r, tc)
        rel = ecef - orb.obs_ecef
        enu = rel @ orb.enu_m.T
        rng = np.linalg.norm(enu, axis=-1)
        el = np.degrees(np.arcsin(np.clip(enu[..., 2] / np.where(rng > 0, rng, 1), -1, 1)))
        az = np.degrees(np.arctan2(enu[..., 0], enu[..., 1])) % 360
        ok = (err == 0) & np.isfinite(rng)
        sl = slice(c0, c0 + len(tc))
        vis[:, sl] = ok & lit & (el >= MIN_EL)
        el_all[:, sl], az_all[:, sl], rng_all[:, sl] = el, az, rng
        alt_all[:, sl] = np.linalg.norm(ecef, axis=-1) - 6378.137

    passes = []
    contiguous = np.diff(ts) <= STEP_S * 1.5
    for i in np.nonzero(vis.any(axis=1))[0]:
        row = vis[i]
        j = 0
        while j < len(ts):
            if not row[j]:
                j += 1
                continue
            k = j
            while k + 1 < len(ts) and row[k + 1] and contiguous[k]:
                k += 1
            seg = slice(j, k + 1)
            m = j + int(np.argmax(el_all[i, seg]))
            passes.append({"idx": int(i), "norad_id": int(orb.ids[i]), "name": orb.names[i], "launch": orb.launch[i] if orb.launch else "",
                           "start": float(ts[j]), "end": float(ts[k]), "max_t": float(ts[m]),
                           "start_az": float(az_all[i, j]), "end_az": float(az_all[i, k]),
                           "max_az": float(az_all[i, m]), "max_el": float(el_all[i, m]),
                           "alt_km": float(alt_all[i, m]), "range_km": float(rng_all[i, m]),
                           "track": [[round(float(az_all[i, q]), 1), round(float(el_all[i, q]), 1)] for q in range(j, k + 1)]})
            j = k + 1

    # Trains: satellites flying in a tight string (see train_members), grouped into one event per pass
    # of the string over your sky.
    fresh = fresh_launches(orb)
    member = train_members(orb, t0)
    by_train: dict[str, list[dict]] = {}
    for p in passes:
        key = member.get(p["idx"])
        if key:
            by_train.setdefault(key, []).append(p)
    used, events = set(), []
    for key, ps in by_train.items():
        ps.sort(key=lambda p: p["max_t"])
        i = 0
        while i < len(ps):
            j = i
            while j + 1 < len(ps) and ps[j + 1]["max_t"] - ps[j]["max_t"] <= TRAIN_GAP_S:
                j += 1
            group = ps[i:j + 1]
            if len(group) >= 3:                      # some of the string can be low or in shadow
                used.update(id(p) for p in group)
                events.append(_event("train", group, key.split("#")[0] in fresh, key))
            i = j + 1
    for p in passes:
        if id(p) not in used and p["alt_km"] < LOW_SINGLE_KM and "[DTC]" not in p["name"]:
            used.add(id(p))
            events.append(_event("low", [p]))
    events.sort(key=lambda e: e["start"])
    faint = sorted((p for p in passes if id(p) not in used), key=lambda p: -p["max_el"])[:12]
    faint = [_event("faint", [p]) for p in sorted(faint, key=lambda p: p["start"])]
    return {"computed_at": started, "took_s": round(time.time() - started, 1), "from": t0, "hours": hours,
            "twilight": twilight, "events": events, "faint": faint,
            "stats": {"passes": len(passes), "dark_steps": int(len(ts)), "satellites": S}}


def train_members(orb, t: float) -> dict[int, str]:
    """Satellite index -> string key, for 4+ satellites of one launch in the same orbital plane (node
    within 1°) each within TRAIN_SPREAD_DEG of the next along the orbit. Satellites already spread out in
    their plane sit 10°+ apart, so only a string that hasn't dispersed yet qualifies."""
    if orb.sats is None or not orb.launch:
        return {}
    jd, fr = jd_parts(np.array([t]))
    err, r, v = orb.sats.sgp4(jd, fr)
    r, v, ok = r[:, 0], v[:, 0], err[:, 0] == 0
    h = np.cross(r, v)
    node = np.stack([-h[:, 1], h[:, 0], np.zeros(len(h))], axis=-1)                 # z × h
    raan = np.degrees(np.arctan2(node[:, 1], node[:, 0])) % 360
    nn = node / np.maximum(np.linalg.norm(node, axis=1), 1e-9)[:, None]
    u = np.degrees(np.arccos(np.clip(np.sum(nn * r, 1) / np.maximum(np.linalg.norm(r, axis=1), 1e-9), -1, 1)))
    u = np.where(r[:, 2] >= 0, u, 360 - u)                                          # argument of latitude
    by_launch: dict[str, list[int]] = {}
    for i, l in enumerate(orb.launch):
        if l and ok[i] and np.isfinite(u[i]):
            by_launch.setdefault(l, []).append(i)
    out: dict[int, str] = {}
    for launch, idx in by_launch.items():
        if len(idx) < 4:
            continue
        idx.sort(key=lambda i: raan[i])
        planes, cur = [], [idx[0]]
        for a, b in zip(idx, idx[1:]):
            if abs(((raan[b] - raan[a] + 180) % 360) - 180) > 1.0:
                planes.append(cur); cur = []
            cur.append(b)
        planes.append(cur)
        for plane in planes:
            if len(plane) < 4:
                continue
            plane.sort(key=lambda i: u[i])
            gaps = [((u[plane[(k + 1) % len(plane)]] - u[plane[k]]) % 360) for k in range(len(plane))]
            start = (int(np.argmax(gaps)) + 1) % len(plane)                          # cut at the widest gap
            ring = plane[start:] + plane[:start]
            group = [ring[0]]
            for a, b in zip(ring, ring[1:]):
                if (u[b] - u[a]) % 360 <= TRAIN_SPREAD_DEG:
                    group.append(b)
                    continue
                if len(group) >= 4:
                    key = f"{launch}#{min(int(orb.ids[i]) for i in group)}"
                    out.update({i: key for i in group})
                group = [b]
            if len(group) >= 4:
                key = f"{launch}#{min(int(orb.ids[i]) for i in group)}"
                out.update({i: key for i in group})
    return out


def fresh_launches(orb, window: int = 20) -> set[str]:
    """Launch IDs within `window` launch numbers of the newest one in the catalogue (~3 weeks).
    Their satellites are still climbing in a tight string: the bright 'train' people notice."""
    ids = []
    for l in set(orb.launch or []):
        try:
            ids.append((int(l[:4]), int(l[5:8]), l))
        except ValueError:
            continue
    if not ids:
        return set()
    y, n, _ = max(ids)
    return {l for yy, nn, l in ids if (yy == y and nn >= n - window) or yy > y}


def _event(kind: str, group: list[dict], fresh: bool = False, train: str | None = None) -> dict:
    first = min(group, key=lambda p: p["start"])
    last = max(group, key=lambda p: p["end"])
    top = max(group, key=lambda p: p["max_el"])
    alt = sum(p["alt_km"] for p in group) / len(group)
    return {"id": f"{kind}-{train or first['norad_id']}-{int(first['start'] // 600)}", "kind": kind, "train": train,
            "fresh": fresh, "launch": first.get("launch", ""),
            "start": first["start"], "end": last["end"], "max_t": top["max_t"],
            "from": compass(first["start_az"]), "to": compass(first["end_az"]),
            "start_az": round(first["start_az"], 1), "end_az": round(first["end_az"], 1),
            "max_az": round(top["max_az"], 1), "max_el": round(top["max_el"], 1),
            "alt_km": round(alt), "count": len(group),
            "names": [p["name"] for p in sorted(group, key=lambda p: p["start"])][:6], "track": top["track"],
            "duration_min": round((last["end"] - first["start"]) / 60, 1)}


def next_passes(orb, idx, t0: float | None = None, hours: float = 24, step: float = 30.0,
                min_el: float = MIN_EL, limit: int = 3) -> list[list[dict]]:
    """The next passes over the observer of the satellites at idx, any time of day.

    Each pass: start/end/max time, directions, top elevation, and eye=True when the satellite is sunlit
    while the sky is dark somewhere in the pass (the times you could see it without a telescope)."""
    t0 = time.time() if t0 is None else t0
    idx = [int(i) for i in idx]
    out: list[list[dict]] = [[] for _ in idx]
    if not idx or orb.sats is None:
        return out
    arr = SatrecArray([orb._objs[i] for i in idx])
    ts = np.arange(t0, t0 + hours * 3600, step)
    dark = sun_elevation(orb, ts) <= DARK_SUN_EL
    el_all = np.empty((len(idx), len(ts)), dtype=np.float32)
    az_all = np.empty_like(el_all)
    lit_all = np.zeros(el_all.shape, dtype=bool)
    for c0 in range(0, len(ts), 360):
        tc = ts[c0:c0 + 360]
        jd, fr = jd_parts(tc)
        err, r, _ = arr.sgp4(jd, fr)
        sun = sun_eci(tc)[None, :, :]
        d = np.sum(r * sun, axis=-1)
        lit = (d > 0) | (np.linalg.norm(r - d[..., None] * sun, axis=-1) > R_SHADOW_KM)
        enu = (_eci_to_ecef(r, tc) - orb.obs_ecef) @ orb.enu_m.T
        rng = np.linalg.norm(enu, axis=-1)
        sl = slice(c0, c0 + len(tc))
        el_all[:, sl] = np.where(err == 0, np.degrees(np.arcsin(np.clip(enu[..., 2] / np.where(rng > 0, rng, 1), -1, 1))), -90)
        az_all[:, sl] = np.degrees(np.arctan2(enu[..., 0], enu[..., 1])) % 360
        lit_all[:, sl] = lit
    for k in range(len(idx)):
        up = el_all[k] >= min_el
        j = 0
        while j < len(ts) and len(out[k]) < limit:
            if not up[j]:
                j += 1
                continue
            e = j
            while e + 1 < len(ts) and up[e + 1]:
                e += 1
            m = j + int(np.argmax(el_all[k, j:e + 1]))
            out[k].append({"start": float(ts[j]), "end": float(ts[e]), "max_t": float(ts[m]),
                           "max_el": round(float(el_all[k, m]), 1), "max_az": round(float(az_all[k, m]), 1),
                           "from": compass(float(az_all[k, j])), "to": compass(float(az_all[k, e])),
                           "start_az": round(float(az_all[k, j]), 1), "end_az": round(float(az_all[k, e]), 1),
                           "eye": bool(np.any(lit_all[k, j:e + 1] & dark[j:e + 1])),
                           "track": [[round(float(az_all[k, q]), 1), round(float(el_all[k, q]), 1)]
                                     for q in range(j, e + 1, max(1, (e - j) // 24))]})
            j = e + 1
    return out
