"""Starlink orbit engine: CelesTrak OMM cache + vectorized SGP4 -> topocentric az/el."""
from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from math import pi

import httpx
import numpy as np
from sgp4.api import SatrecArray, Satrec, WGS72
from sgp4.propagation import gstime

from .config import DATA, settings

GP_URL = "https://celestrak.org/NORAD/elements/gp.php?GROUP=starlink&FORMAT=json"
GP_FILE = DATA / "starlink_gp.json"
REFRESH_S = 3 * 3600
STALE_EPOCH_DAYS = 10          # skip element sets older than this (decayed / lost)

# WGS84
_A = 6378.137
_F = 1 / 298.257223563
_E2 = _F * (2 - _F)
_EPOCH0 = datetime(1949, 12, 31, tzinfo=timezone.utc)


def _observer_ecef(lat_deg: float, lon_deg: float, alt_km: float) -> np.ndarray:
    lat, lon = np.radians(lat_deg), np.radians(lon_deg)
    n = _A / np.sqrt(1 - _E2 * np.sin(lat) ** 2)
    return np.array([(n + alt_km) * np.cos(lat) * np.cos(lon),
                     (n + alt_km) * np.cos(lat) * np.sin(lon),
                     (n * (1 - _E2) + alt_km) * np.sin(lat)])


def _ecef_to_enu_matrix(lat_deg: float, lon_deg: float) -> np.ndarray:
    lat, lon = np.radians(lat_deg), np.radians(lon_deg)
    sl, cl, so, co = np.sin(lat), np.cos(lat), np.sin(lon), np.cos(lon)
    return np.array([[-so, co, 0.0],
                     [-sl * co, -sl * so, cl],
                     [cl * co, cl * so, sl]])


def jd_parts(unix_ts: np.ndarray | float) -> tuple[np.ndarray, np.ndarray]:
    days = np.asarray(unix_ts, dtype=float) / 86400.0 + 2440587.5
    jd = np.floor(days - 0.5) + 0.5
    return jd, days - jd


def gp_age_s() -> float | None:
    return time.time() - GP_FILE.stat().st_mtime if GP_FILE.exists() else None


_last_attempt = 0.0


def refresh_gp(force: bool = False) -> bool:
    """Download CelesTrak elements if the cache is missing or older than 3 h. Returns True if updated."""
    global _last_attempt
    age = gp_age_s()
    if not force and age is not None and (age < REFRESH_S or time.time() - _last_attempt < 1800):
        return False
    _last_attempt = time.time()
    try:
        r = httpx.get(GP_URL, headers={"User-Agent": "starlink-sky/0.1"}, timeout=60)
        r.raise_for_status()
        data = r.json()
        if not isinstance(data, list) or len(data) < 1000:
            raise ValueError(f"unexpected payload ({len(data) if isinstance(data, list) else type(data)})")
    except Exception as exc:  # keep using the cache; CelesTrak rate-limits repeat downloads
        if GP_FILE.exists():   # retry in 30 min; file mtime keeps reporting the true TLE age
            print(f"[orbits] CelesTrak refresh failed ({exc}); keeping cache")
            return False
        raise
    tmp = GP_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(GP_FILE)
    return True


def _satrec(rec: dict) -> Satrec:
    epoch_dt = datetime.strptime(rec["EPOCH"], "%Y-%m-%dT%H:%M:%S.%f").replace(tzinfo=timezone.utc)
    epoch = (epoch_dt - _EPOCH0).total_seconds() / 86400.0
    norad = int(rec["NORAD_CAT_ID"])
    sat = Satrec()
    sat.sgp4init(
        WGS72, "i", norad if norad <= 339999 else 0, epoch,
        float(rec["BSTAR"]),
        float(rec["MEAN_MOTION_DOT"]) / (1036800.0 / pi),
        float(rec["MEAN_MOTION_DDOT"]) / (2985984000.0 / 2.0 / pi),
        float(rec["ECCENTRICITY"]),
        np.radians(float(rec["ARG_OF_PERICENTER"])),
        np.radians(float(rec["INCLINATION"])),
        np.radians(float(rec["MEAN_ANOMALY"])),
        float(rec["MEAN_MOTION"]) / 720.0 * pi,
        np.radians(float(rec["RA_OF_ASC_NODE"])),
    )
    return sat


class OrbitEngine:
    def __init__(self, lat: float = settings.lat, lon: float = settings.lon, alt_m: float = settings.alt_m, gp_file=GP_FILE):
        self.lat, self.lon = lat, lon
        self.gp_file = gp_file                     # another file for satellites that aren't Starlink (others.py)
        self.obs_ecef = _observer_ecef(lat, lon, alt_m / 1000.0)
        self.enu_m = _ecef_to_enu_matrix(lat, lon)
        self.loaded_mtime = 0.0
        self.names: list[str] = []
        self.ids = np.zeros(0, dtype=np.int64)
        self.sats: SatrecArray | None = None
        self.dishable = np.zeros(0, dtype=bool)
        self.launch: list[str] = []
        self.objid: list[str] = []                 # international designator, e.g. "2026-256A"
        self.revs = np.zeros(0, dtype=np.int64)    # orbits completed at the element set's epoch
        self._objs: list[Satrec] = []
        self.group: list[str] = []

    def load(self, refresh: bool = True) -> None:
        if refresh and self.gp_file == GP_FILE:
            refresh_gp()
        mtime = self.gp_file.stat().st_mtime
        if self.sats is not None and mtime == self.loaded_mtime:
            return
        now = datetime.now(timezone.utc)
        recs, sats = [], []
        for rec in json.loads(self.gp_file.read_text()):
            try:
                ep = datetime.strptime(rec["EPOCH"], "%Y-%m-%dT%H:%M:%S.%f").replace(tzinfo=timezone.utc)
                if (now - ep).days > STALE_EPOCH_DAYS:
                    continue
                sats.append(_satrec(rec))
                recs.append(rec)
            except Exception:
                continue
        self.names = [r["OBJECT_NAME"] for r in recs]
        self.launch = [r.get("OBJECT_ID", "")[:8] for r in recs]          # e.g. "2026-256": groups launch trains
        self.objid = [r.get("OBJECT_ID", "") for r in recs]
        self.group = [r.get("_GROUP", "starlink") for r in recs]
        self.revs = np.array([int(r.get("REV_AT_EPOCH") or 0) for r in recs], dtype=np.int64)
        self.ids = np.array([int(r["NORAD_CAT_ID"]) for r in recs], dtype=np.int64)
        self.dishable = np.array(["[DTC]" not in n for n in self.names])   # direct-to-cell sats excluded
        self._objs = sats
        self.sats = SatrecArray(sats)
        self.loaded_mtime = mtime

    @property
    def count(self) -> int:
        return len(self.names)

    def topocentric(self, unix_ts, idx: np.ndarray | None = None, with_ecef: bool = False):
        """ENU unit vectors, range (km), altitude (km) for every satellite at each time.

        Returns enu_unit (S,T,3), range_km (S,T), alt_km (S,T), ok (S,T) [, ecef km (S,T,3)]."""
        ts = np.atleast_1d(np.asarray(unix_ts, dtype=float))
        jd, fr = jd_parts(ts)
        arr = self.sats if idx is None else SatrecArray([self._objs[i] for i in idx])
        err, r_teme, _ = arr.sgp4(jd, fr)                      # (S,T,3) km, TEME
        g = np.array([gstime(a + b) for a, b in zip(jd, fr)])  # GMST per time
        c, s = np.cos(g), np.sin(g)
        x = c * r_teme[..., 0] + s * r_teme[..., 1]
        y = -s * r_teme[..., 0] + c * r_teme[..., 1]
        ecef = np.stack([x, y, r_teme[..., 2]], axis=-1)
        rel = ecef - self.obs_ecef
        enu = rel @ self.enu_m.T
        rng = np.linalg.norm(enu, axis=-1)
        alt = np.linalg.norm(ecef, axis=-1) - _A
        ok = (err == 0) & np.isfinite(rng)
        out = (enu / np.where(rng > 0, rng, 1)[..., None], rng, alt, ok)
        return out + (ecef,) if with_ecef else out

    def visible(self, unix_ts: float, min_el: float = settings.min_el_deg) -> list[dict]:
        enu, rng, alt, ok, ecef = self.topocentric(unix_ts, with_ecef=True)
        e = enu[:, 0]
        x, y, z = ecef[:, 0, 0], ecef[:, 0, 1], ecef[:, 0, 2]          # the point on Earth right below each one
        sub_lon = np.degrees(np.arctan2(y, x))
        sub_lat = np.degrees(np.arctan2(z, np.hypot(x, y) * (1 - 0.00669438)))    # geodetic (WGS-84), ~0.1°
        el = np.degrees(np.arcsin(np.clip(e[:, 2], -1, 1)))
        az = np.degrees(np.arctan2(e[:, 0], e[:, 1])) % 360
        sel = np.where(ok[:, 0] & (el >= min_el))[0]
        return [{"norad_id": int(self.ids[i]), "name": self.names[i],
                 "az": round(float(az[i]), 3), "el": round(float(el[i]), 3),
                 "range_km": round(float(rng[i, 0]), 1), "alt_km": round(float(alt[i, 0]), 1),
                 "sub_lat": round(float(sub_lat[i]), 2), "sub_lon": round(float(sub_lon[i]), 2)}
                for i in sel]


def enu_to_azel(v: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    az = np.degrees(np.arctan2(v[..., 0], v[..., 1])) % 360
    el = np.degrees(np.arcsin(np.clip(v[..., 2], -1, 1)))
    return az, el


def azel_to_enu(az_deg, el_deg) -> np.ndarray:
    az, el = np.radians(az_deg), np.radians(el_deg)
    return np.stack([np.cos(el) * np.sin(az), np.cos(el) * np.cos(az), np.sin(el)], axis=-1)
