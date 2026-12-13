"""The whole Starlink fleet: the Earth view's satellites, the shells, and each satellite's life story.

The page moves every satellite itself (web/orbit.js) from compact circular elements the Mac builds after
each orbit refresh. This module also sorts the fleet into shells (crowds flying at one inclination and one
height), works out each satellite's stage of life, and keeps a small daily altitude log, so the stages and
the "coming down" list rest more and more on how each satellite has actually been moving.

Launch and reentry dates come from CelesTrak's satellite catalogue (SATCAT), downloaded at most once a day.
Nothing here sends anything about the dish or its location anywhere.
"""
from __future__ import annotations

import json
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone

import httpx
import numpy as np

from . import passes
from .config import DATA
from .orbits import jd_parts

SATCAT_URL = "https://celestrak.org/satcat/records.php?NAME=STARLINK&FORMAT=JSON"
SATCAT_FILE = DATA / "starlink_satcat.json"
SATCAT_REFRESH_S = 24 * 3600
ALT_FILE = DATA / "alt_history.json"
ALT_KEEP_DAYS = 60
RE, MU = 6378.137, 398600.4418
INC_CLASSES = [(28, 34), (40, 46), (50, 56), (67, 73), (95, 100)]     # the inclinations Starlink flies
SHELL_MIN = 300          # at least this many satellites within ±SHELL_HALF km of one height make a shell
SHELL_HALF = 10.0
NEW_DAYS = 150           # launched this recently and not yet in a shell: still climbing
STAGES = ["working", "climbing", "retiring", "coming_down", "off_shell"]
WORKING, CLIMBING, RETIRING, COMING_DOWN, OFF_SHELL = range(5)


# ---- catalogue (launch and reentry dates) ---------------------------------------------------
_satcat_try = 0.0


def refresh_satcat() -> bool:
    """Download the Starlink catalogue if the cache is older than a day (retry at most every 6 h)."""
    global _satcat_try
    age = time.time() - SATCAT_FILE.stat().st_mtime if SATCAT_FILE.exists() else None
    if (age is not None and age < SATCAT_REFRESH_S) or time.time() - _satcat_try < 6 * 3600:
        return False
    _satcat_try = time.time()
    try:
        r = httpx.get(SATCAT_URL, headers={"User-Agent": "starlink-sky/0.1"}, timeout=90)
        r.raise_for_status()
        data = r.json()
        if not isinstance(data, list) or len(data) < 1000:
            raise ValueError(f"unexpected payload ({len(data) if isinstance(data, list) else type(data)})")
    except Exception as exc:              # keep the old copy; launch dates barely change
        print(f"[fleet] catalogue refresh failed ({exc})")
        return False
    tmp = SATCAT_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(SATCAT_FILE)
    return True


def load_catalog() -> dict:
    empty = {"by_id": {}, "launch_dates": {}, "launched": Counter(), "down": Counter(), "decays": [], "total": 0}
    if not SATCAT_FILE.exists():
        return empty
    try:
        rows = json.loads(SATCAT_FILE.read_text())
    except Exception as exc:
        print(f"[fleet] catalogue unreadable ({exc})")
        return empty
    cat = empty | {"total": len(rows), "launched": Counter(), "down": Counter()}
    for r in rows:
        lid = (r.get("OBJECT_ID") or "")[:8]
        cat["by_id"][int(r["NORAD_CAT_ID"])] = r
        if r.get("LAUNCH_DATE") and lid:
            cat["launch_dates"].setdefault(lid, r["LAUNCH_DATE"])
            cat["launched"][lid] += 1
        if r.get("DECAY_DATE"):
            cat["down"][lid] += 1
    cat["decays"] = sorted(((r["DECAY_DATE"], r["OBJECT_NAME"], int(r["NORAD_CAT_ID"]), r.get("LAUNCH_DATE"))
                            for r in rows if r.get("DECAY_DATE")), reverse=True)
    return cat


def launch_dates(lids: list[str], cat: dict) -> dict[str, tuple[str, bool]]:
    """Launch id ("2026-256") -> (ISO date, estimated?). The catalogue lags the newest launches by a few
    weeks; those dates are estimated from the launch number and that year's pace, never past today."""
    known = cat["launch_dates"]
    out = {}
    by_year: dict[str, list[tuple[int, int]]] = {}
    for k, v in known.items():
        try:
            by_year.setdefault(k[:4], []).append((int(k[5:8]), date.fromisoformat(v).toordinal()))
        except ValueError:
            continue
    today = date.today().toordinal()
    for lid in set(lids):
        if lid in known:
            out[lid] = (known[lid], False)
            continue
        try:
            yr, num = int(lid[:4]), int(lid[5:8])
        except ValueError:
            continue
        pts = sorted(by_year.get(lid[:4], []))
        if len(pts) >= 2:
            n, d = np.array([p[0] for p in pts], float), np.array([p[1] for p in pts], float)
            pace = (d[-1] - d[0]) / max(1.0, n[-1] - n[0])          # days per launch this year
            est = np.interp(num, n, d) if num <= n[-1] else d[-1] + (num - n[-1]) * pace
        else:
            est = date(yr, 1, 1).toordinal() + num * 365 / 300
        out[lid] = (date.fromordinal(int(min(est, today))).isoformat(), True)
    return out


# ---- daily altitude log ----------------------------------------------------------------------
def mean_alt(orb) -> np.ndarray:
    """Height above the equator's radius from each element set's mean motion (km): steadier than the
    instantaneous height, which swings a few km around every orbit."""
    n = np.array([s.no_kozai for s in orb._objs]) / 60.0          # rad/s
    return (MU / np.maximum(n, 1e-9) ** 2) ** (1 / 3) - RE


def _read_alt() -> dict:
    try:
        return json.loads(ALT_FILE.read_text())
    except Exception:
        return {}


def record_alt(orb) -> bool:
    """Add today's heights to the log (once a day), keeping the last ALT_KEEP_DAYS days."""
    if orb.sats is None:
        return False
    day = date.today().isoformat()
    log = _read_alt()
    if day in log:
        return False
    alt = mean_alt(orb)
    log[day] = {"ids": [int(i) for i in orb.ids], "alt": [round(float(a), 1) for a in alt]}
    for k in sorted(log)[:-ALT_KEEP_DAYS]:
        del log[k]
    tmp = ALT_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(log, separators=(",", ":")))
    tmp.replace(ALT_FILE)
    return True


def trends(orb, alt_now: np.ndarray, log: dict) -> tuple[np.ndarray, int]:
    """km/day from the log entry nearest 5 days ago (at least 2 days old); NaN where there's none yet."""
    out = np.full(len(alt_now), np.nan)
    today = date.today()
    best, best_d = None, None
    for k in log:
        d = (today - date.fromisoformat(k)).days
        if d >= 2 and (best is None or abs(d - 5) < abs(best_d - 5)):
            best, best_d = k, d
    if best is None:
        return out, 0
    then = dict(zip(log[best]["ids"], log[best]["alt"]))
    for i, nid in enumerate(orb.ids.tolist()):
        a = then.get(nid)
        if a is not None:
            out[i] = (alt_now[i] - a) / best_d
    return out, best_d


# ---- circular elements (shared with tools/make_demo.py) -------------------------------------
def circular(orb, t0: float, sel: np.ndarray | None = None) -> dict:
    """Circular-orbit elements at t0, with rates measured from SGP4 over 6 h (web/orbit.js moves them).
    Good to a degree or two for a day or so: plenty for a globe; the dome itself uses full SGP4."""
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
        return inc, raan, np.arctan2(su, cu), rn, ok
    dt = 6 * 3600.0
    with np.errstate(invalid="ignore", divide="ignore"):
        i0, o0, u0, r0, ok0 = state(t0)
        _, o1, u1, _, ok1 = state(t0 + dt)
    n_guess = np.sqrt(398600.4418 / r0 ** 3)
    du = (u1 - u0) % (2 * np.pi)
    k = np.round((n_guess * dt - du) / (2 * np.pi))
    udot = (du + 2 * np.pi * k) / dt
    odot = (((o1 - o0) + np.pi) % (2 * np.pi) - np.pi) / dt
    alt = r0 - RE
    keep = ok0 & ok1 & np.isfinite(u0) & np.isfinite(udot) & (alt > 120) & (alt < 2500)
    if sel is not None:
        keep &= np.isin(np.arange(len(keep)), sel)
    sel = np.flatnonzero(keep)
    return {"t0": round(t0, 1), "sel": sel,
            "ids": [int(orb.ids[i]) for i in sel], "names": [orb.names[i] for i in sel],
            "inc": [round(float(np.degrees(i0[i])), 2) for i in sel],
            "raan": [round(float(np.degrees(o0[i])), 2) for i in sel],
            "u": [round(float(np.degrees(u0[i])), 2) for i in sel],
            "udot": [round(float(np.degrees(udot[i])), 9) for i in sel],
            "odot": [round(float(np.degrees(odot[i]) * 86400), 5) for i in sel],
            "r": [round(float(r0[i]), 1) for i in sel]}


def find_shells(inc: np.ndarray, alt: np.ndarray, dtc: np.ndarray) -> tuple[np.ndarray, list[dict], np.ndarray]:
    """Crowds of satellites at one inclination and height. Returns (shell per satellite or -1, shells,
    inclination class per satellite or -1)."""
    cls = np.full(len(inc), -1)
    for k, (a, b) in enumerate(INC_CLASSES):
        cls[(inc >= a) & (inc < b)] = k
    member = np.full(len(inc), -1)
    found = []
    for k in range(len(INC_CLASSES)):
        free = np.flatnonzero(cls == k)
        while len(free) >= SHELL_MIN:
            s = np.sort(alt[free])
            j = np.searchsorted(s, s + 2 * SHELL_HALF, side="right")
            cnt = j - np.arange(len(s))
            b = int(np.argmax(cnt))
            if cnt[b] < SHELL_MIN:
                break
            centre = float(np.median(s[b:j[b]]))
            m = free[np.abs(alt[free] - centre) <= SHELL_HALF]
            found.append((k, centre, m))
            member[m] = len(found) - 1
            free = free[member[free] < 0]
    order = sorted(range(len(found)), key=lambda q: (-round(float(np.median(inc[found[q][2]]))), found[q][1]))
    remap = {old: new for new, old in enumerate(order)}
    member = np.where(member >= 0, np.vectorize(lambda m: remap.get(m, -1))(member), -1) if len(found) else member
    shells = []
    for new, old in enumerate(order):
        k, centre, m = found[old]
        shells.append({"id": new, "inc": round(float(np.median(inc[m])), 1), "alt_km": int(round(centre)),
                       "count": int(len(m)), "direct_to_cell": bool(dtc[m].mean() > 0.5)})
    return member, shells, cls


def _days_left(alt: float, rate: float) -> float | None:
    """A rough time to reentry from the current sink rate. Drag grows as it sinks, so this errs long."""
    if not np.isfinite(rate) or rate > -0.05:
        return None
    return max(0.0, (alt - 150.0) / -rate)


# ---- the fleet ---------------------------------------------------------------------------------
class Fleet:
    """One snapshot of the whole fleet, built after each orbit refresh (a second or two of numpy)."""

    def __init__(self, orb, t0: float | None = None, cat: dict | None = None, log: dict | None = None):
        t0 = time.time() if t0 is None else t0
        self.orb, self.t0 = orb, t0
        self.cat = load_catalog() if cat is None else cat
        self.log = _read_alt() if log is None else log
        self.el = circular(orb, t0)
        sel = self.el["sel"]
        self.sel = sel
        self.pos = {int(orb.ids[i]): k for k, i in enumerate(sel)}       # norad -> row in the payload
        self.alt = mean_alt(orb)[sel]
        self.inc = np.array(self.el["inc"])
        self.dtc = np.array(["[DTC]" in orb.names[i] for i in sel])
        trend, self.trend_days = trends(orb, mean_alt(orb), self.log)
        self.trend = trend[sel]
        ndot = np.array([orb._objs[i].ndot for i in sel]) * (1036800.0 / np.pi)     # MEAN_MOTION_DOT, rev/day²
        n = np.array([orb._objs[i].no_kozai for i in sel]) * 1440 / (2 * np.pi)    # rev/day
        self.drag = -(2 / 3) * (self.alt + RE) / n * 2 * ndot                      # km/day while coasting
        self.lid = [orb.launch[i] for i in sel]
        self.dates = launch_dates(self.lid, self.cat)
        today = date.today().toordinal()
        self.age = np.array([today - date.fromisoformat(self.dates[l][0]).toordinal() if l in self.dates else np.nan
                             for l in self.lid], float)
        self.shell, self.shells, cls = find_shells(self.inc, self.alt, self.dtc)
        self.stage = self._stages(cls)

    def _stages(self, cls: np.ndarray) -> np.ndarray:
        alt, age, tr, shell = self.alt, self.age, self.trend, self.shell
        main = np.full(len(INC_CLASSES), np.nan)           # each inclination's biggest shell height
        for s in sorted(self.shells, key=lambda s: -s["count"]):
            k = next((q for q, (a, b) in enumerate(INC_CLASSES) if a <= s["inc"] < b), None)
            if k is not None and np.isnan(main[k]):
                main[k] = s["alt_km"]
        top = np.where(cls >= 0, main[np.maximum(cls, 0)], np.nan)
        young = age < NEW_DAYS
        falling, rising = tr < -1.0, tr > 0.3                   # NaN compares False: no log yet
        st = np.full(len(alt), OFF_SHELL)
        inshell = shell >= 0
        st[~inshell & young & ~(tr < -0.5)] = CLIMBING
        st[~inshell & rising] = CLIMBING
        st[~inshell & ~young & ~rising & (alt < top - SHELL_HALF)] = RETIRING
        st[inshell & ~falling] = WORKING
        down = (alt < 300) & ~(young & ~(tr < -0.5))
        down |= falling & (alt < 450) & ~young
        down |= (st == RETIRING) & (alt < 340)
        down |= young & (tr < -2.0)                             # a new one that never climbed
        st[down] = COMING_DOWN
        return st

    # -- what the Earth view loads (~1 MB, sent gzipped)
    def payload(self) -> dict:
        lids = sorted(set(self.lid))
        li = {l: k for k, l in enumerate(lids)}
        el = {k: v for k, v in self.el.items() if k != "sel"}
        return el | {
            "alt": [round(float(a), 1) for a in self.alt],
            "shell": self.shell.tolist(), "stage": self.stage.tolist(), "dtc": self.dtc.astype(int).tolist(),
            "launch": [li[l] for l in self.lid],
            "launches": [[l, *self.dates.get(l, (None, True))] for l in lids],
            "shells": self.shells, "stages": STAGES, "counts": self.counts(),
        }

    def counts(self) -> dict:
        c = Counter(self.stage.tolist())
        cut = (date.today() - timedelta(days=30)).isoformat()
        return {"in_orbit": len(self.sel), **{STAGES[k]: int(c.get(k, 0)) for k in range(len(STAGES))},
                "direct_to_cell": int(self.dtc.sum()), "launched_ever": int(self.cat["total"]),
                "came_down_ever": len(self.cat["decays"]),
                "came_down_30d": sum(1 for d in self.cat["decays"] if d[0] >= cut),
                "trend_days": self.trend_days, "computed_at": round(self.t0)}

    # -- the Learn tab: shells, stages, the coming-down list and the ones that just came down
    def summary(self, with_passes: bool = True) -> dict:
        rows = []
        for k in np.flatnonzero((self.stage == COMING_DOWN) | ((self.stage == RETIRING) & (self.alt < 420))):
            rate = self.trend[k] if np.isfinite(self.trend[k]) else self.drag[k]
            rows.append((k, rate, _days_left(float(self.alt[k]), float(rate))))
        rows.sort(key=lambda r: (r[2] is None, r[2] if r[2] is not None else 0, self.alt[r[0]]))
        rows = rows[:40]
        nxt = passes.next_passes(self.orb, [int(self.sel[k]) for k, _, _ in rows], self.t0, hours=24, limit=1) \
            if with_passes and rows else [[] for _ in rows]
        watch = [{"norad_id": int(self.el["ids"][k]), "name": self.el["names"][k], "alt_km": round(float(self.alt[k])),
                  "rate_km_day": round(float(rate), 2), "rate_from": "log" if np.isfinite(self.trend[k]) else "drag",
                  "days_left": None if days is None else round(days, 1), "stage": STAGES[int(self.stage[k])],
                  "launched": self.dates.get(self.lid[k], (None,))[0], "age_days": None if np.isnan(self.age[k]) else int(self.age[k]),
                  "next_pass": (p[0] if p else None)}
                 for (k, rate, days), p in zip(rows, nxt)]
        for w in watch:
            if w["next_pass"]:
                w["next_pass"].pop("track", None)
        recent = [{"date": d, "name": n, "norad_id": i, "launched": l} for d, n, i, l in self.cat["decays"][:12]]
        return {"counts": self.counts(), "shells": self.shells, "watch": watch, "came_down": recent,
                "catalog_age_h": round((time.time() - SATCAT_FILE.stat().st_mtime) / 3600, 1) if SATCAT_FILE.exists() else None}

    # -- one satellite's life story
    def story(self, norad: int) -> dict | None:
        k = self.pos.get(int(norad))
        if k is None:
            return self._gone(int(norad))
        i = int(self.sel[k])
        o = self.orb._objs[i]
        lid = self.lid[k]
        d, est = self.dates.get(lid, (None, True))
        a = float(self.alt[k]) + RE
        period = 2 * np.pi * np.sqrt(a ** 3 / MU)
        # REV_AT_EPOCH wraps and is sometimes reset, so count from the age at today's pace (a little high
        # for the first weeks spent climbing): "about N orbits"
        revs = int(self.age[k] * 86400 / period) if np.isfinite(self.age[k]) else 0
        rate = self.trend[k] if np.isfinite(self.trend[k]) else self.drag[k]
        hist = [[day, rows["alt"][j]] for day, rows in sorted(self.log.items())
                for j in [_index(rows["ids"], int(norad))] if j is not None]
        mates = [q for q, l in enumerate(self.lid) if l == lid]
        sh = int(self.shell[k])
        nxt = passes.next_passes(self.orb, [i], hours=24, limit=2)[0]
        return {"norad_id": int(norad), "name": self.el["names"][k], "intl_id": self.orb.objid[i], "launch_id": lid,
                "launched": d, "launch_estimated": est, "age_days": None if np.isnan(self.age[k]) else int(self.age[k]),
                "launch_in_orbit": len(mates), "launch_total": int(self.cat["launched"].get(lid, 0)) or None,
                "launch_came_down": int(self.cat["down"].get(lid, 0)),
                "alt_km": round(float(self.alt[k]), 1), "inc": round(float(self.inc[k]), 2),
                "period_min": round(float(period) / 60, 1), "speed_kms": round(float(np.sqrt(MU / a)), 2),
                "shell": self.shells[sh] if sh >= 0 else None, "stage": STAGES[int(self.stage[k])],
                "direct_to_cell": bool(self.dtc[k]),
                "rate_km_day": round(float(rate), 3), "rate_from": "log" if np.isfinite(self.trend[k]) else "drag",
                "days_left": (lambda x: None if x is None else round(x, 1))(_days_left(float(self.alt[k]), float(rate)))
                if self.stage[k] in (COMING_DOWN, RETIRING) else None,
                "revs": revs, "distance_km": int(round(revs * 2 * np.pi * a, -5)),
                "epoch": datetime(1949, 12, 31, tzinfo=timezone.utc).timestamp() + (o.jdsatepoch + o.jdsatepochF - 2433281.5) * 86400,
                "history": hist, "next_passes": nxt}

    def _gone(self, norad: int) -> dict | None:
        r = self.cat["by_id"].get(norad)
        if not r:
            return None
        return {"norad_id": norad, "name": r.get("OBJECT_NAME"), "intl_id": r.get("OBJECT_ID"), "launched": r.get("LAUNCH_DATE"),
                "came_down": r.get("DECAY_DATE"), "stage": "came_down" if r.get("DECAY_DATE") else "no_elements"}


def _index(ids: list[int], nid: int) -> int | None:
    try:
        return ids.index(nid)
    except ValueError:
        return None
