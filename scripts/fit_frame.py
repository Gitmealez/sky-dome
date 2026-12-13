#!/usr/bin/env python3
"""Exploratory continuous fit of the map->sky transform against beam tracks.

Searches in-plane rotation (continuous), mirror, theta scale and a shared latency; repeats the
same search with the ephemeris time-shifted (satellite set re-selected) to show the chance level.

Usage: .venv/bin/python scripts/fit_frame.py data/calib_capture_1.json [more captures...]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from backend.frame import quat_matrix                     # noqa: E402
from backend.orbits import OrbitEngine                    # noqa: E402
from calibrate_frame import build_events, group_tracks    # noqa: E402

LAT = np.arange(-12.0, 3.01, 1.0)
ROTS = np.arange(0, 360, 3.0)
SCALES = (0.85, 0.9, 0.95, 1.0, 1.05, 1.1, 1.15)
MIN_VALUE = 0.5          # only clear cells: low-value cells arrive in bursts unrelated to the beam


def prep(orb, tracks, shift):
    out = []
    for tr in tracks:
        times = np.array([e[0] for e in tr])
        enu, _, _, ok = orb.topocentric(times.mean() + shift)
        near = np.flatnonzero(ok[:, 0] & (enu[:, 0, 2] > -0.1))
        near = np.array([i for i in near if "[DTC]" not in orb.names[i]])
        s, _, _, ok2 = orb.topocentric((times[:, None] + LAT[None, :] + shift).ravel(), idx=near)
        s[~ok2] = 0
        out.append(s.reshape(len(near), len(tr), len(LAT), 3))
    return out


def cell_dirs(tracks, n, tmax, rot_deg, flip, scale):
    res = []
    c, half = (n - 1) / 2, n / 2
    a = np.radians(rot_deg)
    for tr in tracks:
        rows = np.array([e[1] for e in tr]); cols = np.array([e[2] for e in tr])
        u, v = (cols - c) / half, (rows - c) / half
        if flip:
            u = -u
        u, v = u * np.cos(a) - v * np.sin(a), u * np.sin(a) + v * np.cos(a)
        r = np.hypot(u, v)
        th = r * np.radians(tmax) * scale
        d = np.stack([np.sin(th) * u / r, np.sin(th) * v / r, np.cos(th)], -1)
        ned = np.stack([quat_matrix(e[3]) @ d[j] for j, e in enumerate(tr)])
        res.append(np.stack([ned[:, 1], ned[:, 0], -ned[:, 2]], -1))
    return res


def search(sat, tracks, n, tmax):
    best = (99, None)
    grid = {}
    for flip in (False, True):
        for sc in SCALES:
            for rot in ROTS:
                cells = cell_dirs(tracks, n, tmax, rot, flip, sc)
                per = np.stack([np.min(np.median(np.degrees(np.arccos(np.clip(
                    np.einsum("selk,ek->sel", s, c), -1, 1))), axis=1), axis=0)
                    for s, c in zip(sat, cells)])               # (tracks, latencies)
                med = np.median(per, axis=0)
                li = int(np.argmin(med))
                grid[(flip, sc, rot)] = med[li]
                if med[li] < best[0]:
                    best = (float(med[li]), (flip, sc, float(rot), float(LAT[li])))
    return best, grid


def main():
    caps = [json.loads(open(p).read()) for p in sys.argv[1:]]
    orb = OrbitEngine(); orb.load(refresh=False)
    tracks = []
    for cap in caps:
        n = cap["meta"]["numRows"]; tmax = cap["meta"]["maxThetaDeg"]
        vals = {}
        for k, p in enumerate(cap["polls"]):
            for i, v in zip(p["changed"], p["vals"]):
                vals[(k, i)] = v
        clear = dict(cap)
        clear["polls"] = [dict(p, changed=[i for i, v in zip(p["changed"], p["vals"]) if v >= MIN_VALUE])
                          for p in cap["polls"]]
        tracks += group_tracks(build_events(clear))
    print(f"{len(tracks)} clear-cell tracks, {sum(len(t) for t in tracks)} cells")

    real, grid = search(prep(orb, tracks, 0.0), tracks, n, tmax)
    print(f"REAL best: {real[0]:.2f} deg at flip={real[1][0]} scale={real[1][1]} rot={real[1][2]} "
          f"latency={real[1][3]:+.1f}s")
    for flip in (False, True):
        row = [grid[(flip, 1.0, r)] for r in ROTS]
        i = int(np.argmin(row))
        print(f"  flip={flip!s:<5} scale 1.0: best rot {ROTS[i]:.0f} deg -> {row[i]:.2f} deg;"
              f" at rot 0 -> {grid[(flip, 1.0, 0.0)]:.2f} deg")
    nulls = []
    for sh in (-1500.0, -900.0, 900.0, 1500.0):
        b, _ = search(prep(orb, tracks, sh), tracks, n, tmax)
        nulls.append(b[0])
        print(f"NULL shift {sh:+.0f}s: best {b[0]:.2f} deg at {b[1]}")
    print(f"real {real[0]:.2f} vs null min {min(nulls):.2f}")


if __name__ == "__main__":
    main()
