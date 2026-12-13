"""Beyond Starlink: the space stations, Hubble, and the other internet constellations (Amazon Kuiper, OneWeb).

They live in their own orbit engine (never in the Starlink one the dish's lock matcher uses), from CelesTrak's
public element sets, each group fetched at most every 12 hours into data/others_gp.json.
"""
from __future__ import annotations

import json
import time

import httpx

from . import passes
from .config import DATA, settings
from .orbits import OrbitEngine

GP = "https://celestrak.org/NORAD/elements/gp.php?{}&FORMAT=json"
# (key, query, label, keep only these catalogue numbers or None for the whole group)
GROUPS = [("stations", "GROUP=stations", "Space stations", {25544: "ISS", 48274: "Tiangong"}),
          ("hubble", "CATNR=20580", "Hubble", {20580: "Hubble"}),
          ("kuiper", "GROUP=kuiper", "Amazon Kuiper", None),
          ("oneweb", "GROUP=oneweb", "OneWeb", None)]
FILE = DATA / "others_gp.json"
PART = DATA / "others"
EVERY = 12 * 3600
NAMED = {nid: name for _, _, _, keep in GROUPS if keep for nid, name in keep.items()}
_try: dict[str, float] = {}


def refresh() -> bool:
    """Fetch any group older than 12 h (one try per group per 2 h), then rebuild the combined file."""
    PART.mkdir(exist_ok=True)
    changed = False
    for key, query, _, keep in GROUPS:
        f = PART / f"{key}.json"
        if f.exists() and time.time() - f.stat().st_mtime < EVERY or time.time() - _try.get(key, 0) < 2 * 3600:
            continue
        _try[key] = time.time()
        try:
            r = httpx.get(GP.format(query), headers={"User-Agent": "starlink-sky/0.1"}, timeout=60)
            r.raise_for_status()
            rows = r.json()
            if not isinstance(rows, list):
                raise ValueError("unexpected payload")
        except Exception as exc:          # keep the old copy (CelesTrak rate-limits repeat downloads)
            print(f"[others] {key} refresh failed ({exc})")
            continue
        if keep:
            rows = [x for x in rows if int(x.get("NORAD_CAT_ID", 0)) in keep]
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(rows))
        tmp.replace(f)
        changed = True
    if changed or not FILE.exists():
        allrows = []
        for key, _, _, _ in GROUPS:
            f = PART / f"{key}.json"
            if f.exists():
                allrows += [x | {"_GROUP": key} for x in json.loads(f.read_text())]
        if allrows:
            tmp = FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps(allrows))
            tmp.replace(FILE)
            return True
    return changed


class Others:
    def __init__(self, lat: float = settings.lat, lon: float = settings.lon, alt_m: float = settings.alt_m):
        self.orb = OrbitEngine(lat, lon, alt_m, gp_file=FILE)
        self.passes: list[dict] = []
        self.passes_at = 0.0

    def load(self) -> bool:
        if not FILE.exists():
            return False
        before = self.orb.loaded_mtime
        self.orb.load(refresh=False)
        return self.orb.loaded_mtime != before

    def visible(self, t: float, min_el: float = 10.0) -> list[dict]:
        if self.orb.sats is None:
            return []
        rows = self.orb.visible(t, min_el)
        pos = {int(n): i for i, n in enumerate(self.orb.ids)}
        for r in rows:
            r["group"] = self.orb.group[pos[r["norad_id"]]]
            r["label"] = NAMED.get(r["norad_id"])
        return rows

    def predict(self, hours: float = 48) -> list[dict]:
        """Passes of the stations and Hubble over the dish, by eye or not, for the next two days."""
        if self.orb.sats is None:
            return []
        idx = [i for i, n in enumerate(self.orb.ids.tolist()) if n in NAMED]
        out = []
        for i, ps in zip(idx, passes.next_passes(self.orb, idx, hours=hours, limit=12)):
            for p in ps:
                out.append(p | {"norad_id": int(self.orb.ids[i]), "name": NAMED[int(self.orb.ids[i])], "group": self.orb.group[i]})
        out.sort(key=lambda p: p["start"])
        self.passes, self.passes_at = out, time.time()
        return out

    def counts(self) -> dict:
        c: dict[str, int] = {}
        for g in self.orb.group:
            c[g] = c.get(g, 0) + 1
        return c

    def labels(self) -> dict:
        return {key: label for key, _, label, _ in GROUPS}
