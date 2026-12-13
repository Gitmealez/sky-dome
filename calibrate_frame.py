#!/usr/bin/env python3
"""Empirical FRAME_UT -> sky calibration (two stages).

Stage A, no satellites: pick the in-plane rotation family from the shape of the observed sky.
  The centroid of every cell the dish has observed must point toward the dish's own
  desiredBoresight, and the outer rim of observed cells must reach down to the elevation mask.
Stage B, satellites: separate what Stage A cannot (the left/right mirror) with beam tracks.
  Changed map cells are grouped into tracks in map space. Each candidate must explain each whole
  track with ONE Starlink satellite in time order, with a single map latency shared by every
  track. A null distribution (ephemeris shifted by several minutes with the satellite set
  re-selected, and in-plane rotations off by 15-45 deg) shows what chance looks like.

Usage:
  .venv/bin/python calibrate_frame.py --seconds 600                 # capture + calibrate
  .venv/bin/python calibrate_frame.py --replay data/a.json data/b.json   # re-score captures
  .venv/bin/python calibrate_frame.py --capture-only data/c.json --seconds 600
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from datetime import datetime, timezone

import numpy as np

from backend import dish
from backend.config import DATA, settings
from backend.frame import FrameTransform, boresight_azel, dish_vectors, save_calibration, to_enu
from backend.orbits import OrbitEngine, azel_to_enu

CAPTURE = DATA / "calib_capture.json"
LATENCIES = np.arange(-15.0, 1.01, 0.5)       # map cell written this long after the beam passed
NULL_SHIFTS_S = tuple(float(x) for x in np.concatenate([-np.arange(420, 3781, 280), np.arange(420, 3781, 280)]))
MIN_TRACK = 4
UNIQUE_ERR = 2.5       # a track is uniquely matched if best sat median < this ...
UNIQUE_GAP = 1.0       # ... and the next-best satellite is at least this much worse


# ---------------------------------------------------------------------------- capture
def capture(seconds: float, interval: float) -> dict:
    polls, prev = [], None
    t_start = time.time()
    t_end = t_start + seconds
    print(f"Capturing for {seconds:.0f}s ...", flush=True)
    m = st = None
    while time.time() < t_end:
        t0 = time.time()
        try:
            m = dish.obstruction_map()
            t1 = time.time()
            st = dish.status()
        except Exception as exc:
            print("  poll error:", exc)
            time.sleep(interval)
            continue
        snr = m["snr"]
        changed = [] if prev is None else [i for i, (a, b) in enumerate(zip(prev, snr)) if a != b]
        al = st.get("alignmentStats", {})
        polls.append({"t": (t0 + t1) / 2, "q": st["ned2dishQuaternion"],
                      "bore": [st.get("boresightAzimuthDeg"), st.get("boresightElevationDeg")],
                      "desired": [al.get("desiredBoresightAzimuthDeg"), al.get("desiredBoresightElevationDeg")],
                      "sq": st.get("signalQuality"), "changed": changed,
                      "vals": [snr[i] for i in changed]})
        prev = snr
        if changed and len(polls) % 30 == 0:
            print(f"  t+{t0 - t_start:5.0f}s  {sum(len(p['changed']) for p in polls)} changed cells so far",
                  flush=True)
        time.sleep(max(0.0, interval - (time.time() - t0)))
    meta = {k: m[k] for k in ("numRows", "numCols", "minElevationDeg", "maxThetaDeg", "mapReferenceFrame")}
    return {"meta": meta, "polls": polls, "final_snr": prev,
            "lat": settings.lat, "lon": settings.lon, "captured_at": datetime.now(timezone.utc).isoformat()}


# ---------------------------------------------------------------------------- tracks
CLEAR_MIN = 0.5   # low-value cells arrive in bursts at unrelated places: not the beam


def build_events(cap: dict, clear_only: bool = True):
    n = cap["meta"]["numRows"]
    ev = []  # (time, row, col, quaternion)
    polls = cap["polls"]
    for k in range(1, len(polls)):
        t = 0.5 * (polls[k - 1]["t"] + polls[k]["t"])
        for i, v in zip(polls[k]["changed"], polls[k].get("vals", [1.0] * len(polls[k]["changed"]))):
            if clear_only and v < CLEAR_MIN:
                continue
            ev.append((t, i // n, i % n, polls[k]["q"]))
    return ev


def group_tracks(ev, max_gap_s=5.0, max_dist=3.5):
    tracks = []
    for j, (t, r, c, _) in enumerate(ev):
        best, bd = None, 1e9
        for tr in tracks:
            tl, rl, cl, _ = ev[tr[-1]]
            d = np.hypot(r - rl, c - cl)
            if t - tl <= max_gap_s and d <= max_dist and d < bd:
                best, bd = tr, d
        if best is None:
            tracks.append([j])
        else:
            best.append(j)
    return [[ev[j] for j in tr] for tr in tracks if len(tr) >= MIN_TRACK]


# ---------------------------------------------------------------------------- stage A
def family_of(tf: FrameTransform) -> str:
    """Transforms that share the same elevation map (mirror pairs) form one family."""
    return {(0, False): "A", (0, True): "A", (2, False): "B", (2, True): "B",
            (1, False): "C", (3, True): "C", (3, False): "D", (1, True): "D"}[(tf.rot, tf.flip)]


def stage_a(caps: list[dict]) -> list[dict]:
    rows = []
    for rot in range(4):
        for flip in (False, True):
            tf = FrameTransform(rot=rot, flip=flip)
            cen_d, rim10, below = [], [], []
            for cap in caps:
                meta, last = cap["meta"], cap["polls"][-1]
                n = meta["numRows"]
                c = (n - 1) / 2
                des = last.get("desired") or [None, None]
                if des[0] is None:
                    al = dish.status().get("alignmentStats", {})
                    des = [al.get("desiredBoresightAzimuthDeg"), al.get("desiredBoresightElevationDeg")]
                snr = np.array(cap["final_snr"])
                obs = snr >= 0
                e = to_enu(dish_vectors(tf, n, meta["maxThetaDeg"]).reshape(-1, 3), tf,
                           meta["mapReferenceFrame"], last["q"])
                el = np.degrees(np.arcsin(np.clip(e[:, 2], -1, 1)))
                cen = e[obs].mean(0)
                cen /= np.linalg.norm(cen)
                cen_d.append(float(np.degrees(np.arccos(np.clip(cen @ azel_to_enu(*des), -1, 1)))))
                rr, cc = np.mgrid[0:n, 0:n]
                rad = np.hypot(rr - c, cc - c).ravel()
                ang = (np.degrees(np.arctan2(rr - c, cc - c)).ravel()) % 360
                rim = []
                for b in range(72):
                    m = obs & (ang >= b * 5) & (ang < b * 5 + 5)
                    if m.any():
                        rim.append(np.flatnonzero(m)[np.argmax(rad[m])])
                rim10.append(float(np.percentile(el[rim], 10)))
                below.append(float(np.mean(el[obs] < meta["minElevationDeg"] - 2)))
            rows.append({"tf": tf, "family": family_of(tf), "centroid_deg": float(np.mean(cen_d)),
                         "rim_p10_el": float(np.mean(rim10)), "below_mask": float(np.mean(below))})
    return rows


# ---------------------------------------------------------------------------- stage B
def track_ephemeris(orb: OrbitEngine, tr, shift_s: float, lats=LATENCIES):
    """Near-sky satellites at this track's (shifted) time, propagated at every event x latency."""
    times = np.array([e[0] for e in tr])
    mid = float(times.mean()) + shift_s
    enu, _, _, ok = orb.topocentric(mid)
    near = np.flatnonzero(ok[:, 0] & (enu[:, 0, 2] > -0.1) & orb.dishable)
    grid = (times[:, None] + np.asarray(lats)[None, :] + shift_s).ravel()   # (E*L)
    s, _, _, ok2 = orb.topocentric(grid, idx=near)
    s[~ok2] = 0.0
    return near, s.reshape(len(near), len(tr), len(lats), 3)


def cell_vectors(tf: FrameTransform, tr, meta) -> np.ndarray:
    n, tmax = meta["numRows"], meta["maxThetaDeg"]
    rows = np.array([e[1] for e in tr]); cols = np.array([e[2] for e in tr])
    dv = dish_vectors(tf, n, tmax, rows, cols)
    return np.stack([to_enu(dv[j], tf, meta["mapReferenceFrame"], tr[j][3]) for j in range(len(tr))])


def evaluate(orb, tracks, metas, tfs, shift_s=0.0):
    """For each transform: per-latency arrays of per-track (best median, runner-up median, sat id)."""
    out = {tf.key: {"best": np.zeros((len(tracks), len(LATENCIES))),
                    "second": np.zeros((len(tracks), len(LATENCIES))),
                    "sat": np.zeros((len(tracks), len(LATENCIES)), dtype=np.int64)} for tf in tfs}
    for ti, (tr, meta) in enumerate(zip(tracks, metas)):
        near, s = track_ephemeris(orb, tr, shift_s)          # (S, E, L, 3)
        for tf in tfs:
            cell = cell_vectors(tf, tr, meta)                 # (E, 3)
            err = np.degrees(np.arccos(np.clip(np.einsum("selk,ek->sel", s, cell), -1, 1)))
            med = np.median(err, axis=1)                       # (S, L)
            order = np.argsort(med, axis=0)
            o = out[tf.key]
            o["best"][ti] = np.take_along_axis(med, order[:1], 0)[0]
            o["second"][ti] = np.take_along_axis(med, order[1:2], 0)[0]
            o["sat"][ti] = orb.ids[near[order[0]]]
    return out


def frozen(orb, tracks, metas, tf, latency, shift_s=0.0):
    """Per-track (best median, runner-up median, sat index) with every parameter fixed."""
    out = []
    for tr, meta in zip(tracks, metas):
        near, s = track_ephemeris(orb, tr, shift_s, lats=[latency])
        cell = cell_vectors(tf, tr, meta)
        err = np.degrees(np.arccos(np.clip(np.einsum("sek,ek->se", s[:, :, 0, :], cell), -1, 1)))
        med = np.median(err, axis=1)
        o = np.argsort(med)
        out.append((float(med[o[0]]), float(med[o[1]]), int(near[o[0]])))
    return out


def matched_frac(rows, err=2.0, gap=1.0) -> float:
    return float(np.mean([(b < err) and (s2 - b >= gap) for b, s2, _ in rows])) if rows else 0.0


def summarize(res: dict) -> dict:
    """Pick the single shared latency that minimizes the median per-track error."""
    best, second = res["best"], res["second"]
    med_by_lat = np.median(best, axis=0)
    li = int(np.argmin(med_by_lat))
    b, s2 = best[:, li], second[:, li]
    unique = (b < UNIQUE_ERR) & (s2 - b >= UNIQUE_GAP)
    return {"median": float(med_by_lat[li]), "latency": float(LATENCIES[li]), "li": li,
            "unique_frac": float(unique.mean()), "per_track": b, "sats": res["sat"][:, li],
            "second": s2}


def geo_arc_enu() -> np.ndarray:
    """Unit ENU vectors to the geostationary arc as seen from home (diagnostic)."""
    from backend.orbits import _ecef_to_enu_matrix, _observer_ecef
    lon = np.radians(np.arange(-180, 180, 0.25))
    geo = np.stack([42164.0 * np.cos(lon), 42164.0 * np.sin(lon), np.zeros_like(lon)], 1)
    g = (geo - _observer_ecef(settings.lat, settings.lon, settings.alt_m / 1000)) @ \
        _ecef_to_enu_matrix(settings.lat, settings.lon).T
    g /= np.linalg.norm(g, axis=1)[:, None]
    return g[g[:, 2] > 0]


# ---------------------------------------------------------------------------- main
def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seconds", type=float, default=600)
    ap.add_argument("--interval", type=float, default=1.0)
    ap.add_argument("--replay", nargs="+", help="score saved capture(s) instead of polling")
    ap.add_argument("--capture-only", metavar="OUT", help="just record a capture to OUT and exit")
    ap.add_argument("--force", action="store_true", help="save the winner even if checks fail")
    a = ap.parse_args()

    if not settings.lat and not settings.lon:
        print("LAT/LON missing in .env"); return 2

    if a.capture_only:
        cap = capture(a.seconds, a.interval)
        open(a.capture_only, "w").write(json.dumps(cap))
        print(f"saved {a.capture_only}: {len(cap['polls'])} polls, "
              f"{sum(len(p['changed']) for p in cap['polls'])} changed cells")
        return 0

    if a.replay:
        caps = [json.loads(open(p).read()) for p in a.replay]
    else:
        caps = [capture(a.seconds, a.interval)]
        CAPTURE.write_text(json.dumps(caps[0]))

    orb = OrbitEngine()
    orb.load()
    print(f"Orbit engine: {orb.count} satellites; observer {settings.lat:.4f},{settings.lon:.4f}")
    q0 = caps[-1]["polls"][-1]["q"]
    bz, be = boresight_azel(q0)
    print(f"Quaternion check: R(q)*z = az {bz:.2f} el {be:.2f}; dish says "
          f"{caps[-1]['polls'][-1]['bore'][0]:.2f} / {caps[-1]['polls'][-1]['bore'][1]:.2f}")

    # ---- Stage A (diagnostic only: where the dish looks depends on obstructions, so no gating)
    rows = stage_a(caps)
    print("\nSTAGE A (diagnostic): observed-sky shape")
    print("  transform              centroid->desired  rim p10 el  below mask")
    for r in sorted(rows, key=lambda r: r["below_mask"]):
        print(f"  {r['tf'].key:<22}   {r['centroid_deg']:5.1f} deg       "
              f"{r['rim_p10_el']:5.1f}      {r['below_mask'] * 100:4.1f}%")

    # ---- Stage B: all 8 cardinal candidates, clear cells only, one shared latency
    tracks, metas = [], []
    for cap in caps:
        for tr in group_tracks(build_events(cap)):
            tracks.append(tr); metas.append(cap["meta"])
    n_events = sum(len(t) for t in tracks)
    print(f"\nSTAGE B (satellites): {len(tracks)} clear-cell tracks, {n_events} cells, "
          f"pooled over {len(caps)} capture(s)")
    if len(tracks) < 6:
        print("Not enough tracks; capture longer."); return 1
    cands = [FrameTransform(rot=r, flip=f) for r in range(4) for f in (False, True)]
    real = {k: summarize(v) for k, v in evaluate(orb, tracks, metas, cands).items()}
    ranked = sorted(cands, key=lambda tf: real[tf.key]["median"])
    for tf in ranked:
        x = real[tf.key]
        print(f"  {tf.key:<22} median {x['median']:5.2f} deg  latency {x['latency']:+5.1f}s")
    win, runner = ranked[0], ranked[1]
    w = real[win.key]

    # ---- Frozen test: every parameter fixed, no search; compare with time-shifted ephemeris
    lat = w["latency"]
    rows_real = frozen(orb, tracks, metas, win, lat)
    rows_zero = frozen(orb, tracks, metas, win, 0.0) if lat != 0 else rows_real
    rows_run = frozen(orb, tracks, metas, runner, real[runner.key]["latency"])
    null_m = [matched_frac(frozen(orb, tracks, metas, win, lat, shift_s=sh)) for sh in NULL_SHIFTS_S]
    geo = geo_arc_enu()
    print(f"\nFROZEN {win.key} @ latency {lat:+.1f}s (no search):")
    for tr, (b, s2, si) in zip(tracks, rows_real):
        enu, _, _, _ = orb.topocentric(np.mean([e[0] for e in tr]) + lat, idx=[si])
        v = enu[0, 0]
        az, el = float(np.degrees(np.arctan2(v[0], v[1])) % 360), float(np.degrees(np.arcsin(v[2])))
        gd = float(np.degrees(np.arccos(np.clip(geo @ v, -1, 1))).min())
        ok = "MATCH" if (b < 2.0 and s2 - b >= 1.0) else "     "
        print(f"  {ok} {len(tr):3d} cells  {orb.names[si]:<22} NORAD {int(orb.ids[si]):<7} {b:5.2f} deg "
              f"(next {s2:5.2f})  az {az:5.1f} el {el:4.1f}  GEO {gd:4.1f} deg")
    m_real, m_zero, m_run = matched_frac(rows_real), matched_frac(rows_zero), matched_frac(rows_run)
    med_real = float(np.median([r[0] for r in rows_real]))
    print(f"  matched: {m_real * 100:.0f}% of tracks (latency 0: {m_zero * 100:.0f}%)  median {med_real:.2f} deg")
    print(f"  runner-up {runner.key}: matched {m_run * 100:.0f}%")
    print(f"  null ({len(null_m)} shifted runs): matched {min(null_m) * 100:.0f}..{np.mean(null_m) * 100:.0f}"
          f"..{max(null_m) * 100:.0f}%")

    passed = bool(m_real >= 0.5 and m_real >= 3 * max(np.mean(null_m), 0.05) and m_real > max(null_m)
                  and med_real < 2.0 and real[runner.key]["median"] - w["median"] >= 1.5)
    win.time_offset_s = lat
    win.meta = {"median_err_deg": round(med_real, 3), "matched_frac": round(m_real, 3),
                "matched_frac_latency0": round(m_zero, 3), "runner_up": runner.key,
                "runner_up_median_deg": round(real[runner.key]["median"], 3),
                "null_matched_mean": round(float(np.mean(null_m)), 3),
                "null_matched_max": round(float(max(null_m)), 3),
                "tracks": len(tracks), "events": n_events, "captures": len(caps),
                "frame": caps[0]["meta"]["mapReferenceFrame"], "lat": settings.lat, "lon": settings.lon,
                "passed": passed, "provisional": not passed,
                "calibrated_at": datetime.now(timezone.utc).isoformat()}
    if passed or a.force:
        save_calibration(win)
        print(f"\n{'PASS' if passed else 'FORCED (provisional)'}: saved {win.key} to {DATA / 'frame_calibration.json'}")
        return 0
    print("\nNOT PASSED: calibration file left unchanged.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
