"""Tree & roof skyline and the dish's daily fingerprint, built from data the server already keeps.

Honesty rules (they shape every number here):
- The dish only reveals its beam when it writes to its obstruction map, which happens mostly in
  sky it has not mapped yet. So "beam seen" and "switches seen" are lower bounds, and where the
  beam was seen follows unmapped sky as much as the dish's preferences.
- "Blocked" means a cell whose long-run mean reading is <= 0.3 (mostly obstructed), the same rule
  the page uses for the red patches.
"""
from __future__ import annotations

import base64
import json
import time
from datetime import datetime

import numpy as np

from .config import DATA

DAILY_FILE = DATA / "sky_daily.jsonl"
BLOCKED = 0.3
SECTORS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
AZ_BINS, EL_BINS = 72, 30          # 5° x 3° grid for the skyline


def _grid(sky):
    """Observed/blocked cells with sky position. Returns (az, el, env) for observed cells."""
    if sky.envelope is None:
        return np.zeros(0), np.zeros(0), np.zeros(0)
    az, el = sky.azel()
    obs = sky.envelope >= 0
    return az[obs], el[obs], sky.envelope[obs]


def _bits(mask: np.ndarray) -> str:
    return base64.b64encode(np.packbits(mask.astype(np.uint8)).tobytes()).decode()


def _unbits(s: str, n: int) -> np.ndarray:
    return np.unpackbits(np.frombuffer(base64.b64decode(s), np.uint8))[:n].astype(bool)


def summary(sky, with_bits: bool = False) -> dict:
    """One snapshot of how much of the dish's sky is blocked, overall and by compass sector."""
    az, el, env = _grid(sky)
    n = int(len(env))
    blocked = env <= BLOCKED
    sec = ((az + 22.5) % 360 // 45).astype(int)
    sectors = {}
    for i, name in enumerate(SECTORS):
        m = sec == i
        sectors[name] = round(float(blocked[m].mean()) * 100, 1) if m.any() else None
    out = {"t": round(time.time()), "date": datetime.now().strftime("%Y-%m-%d"),
           "observed": n, "blocked": int(blocked.sum()),
           "blocked_pct": round(float(blocked.mean()) * 100, 1) if n else None, "sectors": sectors}
    if with_bits and sky.envelope is not None:                 # per-cell masks: compare like with like later
        out["obs_bits"] = _bits(sky.envelope >= 0)
        out["blk_bits"] = _bits((sky.envelope >= 0) & (sky.envelope <= BLOCKED))
    return out


def week_growth(sky, days: float = 7) -> dict | None:
    """Blocked share now vs ~a week ago, over only the cells observed on BOTH days (the map keeps filling
    in, so comparing raw percentages would show growth that isn't trees)."""
    hist = daily_history(60)
    then = next((r for r in reversed(hist) if r["t"] <= time.time() - (days - 0.5) * 86400 and "obs_bits" in r), None)
    if then is None or sky.envelope is None:
        return None
    n = len(sky.envelope)
    common = _unbits(then["obs_bits"], n) & (sky.envelope >= 0)
    if common.sum() < 500:
        return None
    was = _unbits(then["blk_bits"], n) & common
    now = (sky.envelope <= BLOCKED) & common
    az, _ = sky.azel()
    sec = ((az + 22.5) % 360 // 45).astype(int)
    grew = {SECTORS[i]: float((now & (sec == i)).sum() - (was & (sec == i)).sum()) / max(1, (common & (sec == i)).sum()) * 100
            for i in range(8) if (common & (sec == i)).any()}
    nc = float(common.sum())
    return {"since": then["date"], "cells": int(nc),
            "from_pct": round(float(was.sum()) / nc * 100, 1), "to_pct": round(float(now.sum()) / nc * 100, 1),
            "growth": round(float(now.sum() - was.sum()) / nc * 100, 1),
            "worst": max(grew, key=grew.get) if grew else None}


def record_daily(sky) -> dict | None:
    """Append today's summary once per local day (enough observed cells only)."""
    s = summary(sky, with_bits=True)
    if not s["observed"] or s["observed"] < 500:
        return None
    last = None
    if DAILY_FILE.exists():
        lines = DAILY_FILE.read_text().strip().splitlines()
        last = json.loads(lines[-1]) if lines else None
    if last and last.get("date") == s["date"]:
        return None
    with DAILY_FILE.open("a") as f:
        f.write(json.dumps(s) + "\n")
    return s


def daily_history(days: int = 120) -> list[dict]:
    if not DAILY_FILE.exists():
        return []
    rows = [json.loads(x) for x in DAILY_FILE.read_text().strip().splitlines() if x.strip()]
    return rows[-days:]


def skyline(sky) -> dict:
    """Blocked fraction on a 5°x3° az/el grid, plus a silhouette: for each azimuth, how high the
    blocking reaches when it starts at the lowest sky the dish can see."""
    az, el, env = _grid(sky)
    ai = np.clip((az // (360 / AZ_BINS)).astype(int), 0, AZ_BINS - 1)
    ei = np.clip((el // (90 / EL_BINS)).astype(int), 0, EL_BINS - 1)
    obs = np.zeros((AZ_BINS, EL_BINS)); blk = np.zeros((AZ_BINS, EL_BINS))
    np.add.at(obs, (ai, ei), 1)
    np.add.at(blk, (ai, ei), (env <= BLOCKED).astype(float))
    frac = np.where(obs > 0, blk / np.maximum(obs, 1), -1.0)
    silhouette = []
    for a in range(AZ_BINS):
        col = frac[a]
        seen = np.nonzero(col >= 0)[0]
        top = 0.0
        if len(seen):
            for e in range(seen[0], EL_BINS):          # walk up from the lowest observed band
                if col[e] < 0:
                    continue
                if col[e] >= 0.5:
                    top = (e + 1) * 90 / EL_BINS
                else:
                    break
        silhouette.append(round(top, 1))
    cells = [[round((a + 0.5) * 360 / AZ_BINS, 1), round((e + 0.5) * 90 / EL_BINS, 1), round(float(frac[a, e]), 2)]
             for a in range(AZ_BINS) for e in range(EL_BINS) if frac[a, e] > 0]
    s = summary(sky)
    worst = max(((k, v) for k, v in s["sectors"].items() if v is not None), key=lambda kv: kv[1], default=(None, None))
    hist = daily_history()
    try:
        wg = week_growth(sky)
    except Exception:                      # a bad old record must not take the panel down
        wg = None
    return {"summary": s, "worst_sector": worst[0], "worst_pct": worst[1],
            "silhouette": silhouette, "az_step": 360 / AZ_BINS, "el_step": 90 / EL_BINS,
            "min_el": round(float(sky.min_el), 1), "cells": cells,
            "history": [{"date": r["date"], "blocked_pct": r["blocked_pct"]} for r in hist],
            "week_change": wg["growth"] if wg else None, "week": wg}


def fingerprint(hist, names: dict[int, str], hours: float = 24, max_points: int = 20000) -> dict:
    """What the history shows about the dish over the last `hours`: beam directions, switches seen,
    satellites matched. All counts are lower bounds (see module docstring)."""
    t1 = time.time()
    t0 = t1 - hours * 3600
    with hist.lock:
        ticks = hist.db.execute("SELECT t, beam_az, beam_el, lock_id FROM ticks WHERE t >= ? ORDER BY t", (t0,)).fetchall()
    n = len(ticks)
    beams = [(t, az, el, 1 if lid else 0) for t, az, el, lid in ticks if az is not None]
    locks: dict[int, int] = {}
    for _, _, _, lid in ticks:
        if lid:
            locks[lid] = locks.get(lid, 0) + 1
    top = sorted(locks.items(), key=lambda kv: -kv[1])[:5]
    nb = max(1, int(round(hours)))
    per_hour = [{"beam": 0, "ticks": 0, "switches": 0} for _ in range(nb)]
    for t, az, _, _ in ticks:
        h = min(nb - 1, int((t - t0) // 3600))
        per_hour[h]["ticks"] += 1
        per_hour[h]["beam"] += az is not None
    switches, prev = 0, None          # a switch = the matched satellite changed (gaps without a match are skipped)
    for t, _, _, lid in ticks:
        if lid:
            if prev is not None and lid != prev:
                switches += 1
                per_hour[min(nb - 1, int((t - t0) // 3600))]["switches"] += 1
            prev = lid
    if len(beams) > max_points:
        step = len(beams) / max_points
        beams = [beams[int(i * step)] for i in range(max_points)]
    first = ticks[0][0] if ticks else None
    return {"from": t0, "to": t1, "hours": hours, "first_tick": first,
            "covered_hours": round((t1 - first) / 3600, 1) if first else 0,
            "ticks": n, "beam_ticks": sum(1 for r in ticks if r[1] is not None),
            "lock_ticks": sum(locks.values()), "switches_seen": switches, "satellites_matched": len(locks),
            "top": [{"norad_id": k, "name": names.get(k, str(k)), "ticks": v} for k, v in top],
            "per_hour": per_hour,
            "beams": [[round(t, 1), round(az, 1), round(el, 1), lk] for t, az, el, lk in beams]}
