"""Outside feeds the page explains: space weather (NOAA SWPC) and upcoming Starlink launches (The Space
Devs' Launch Library 2). The Mac fetches and caches them, so the page and the iPhone app keep talking only to
this server. Neither request carries the dish's location or anything else about you.

  space weather  every 30 min  services.swpc.noaa.gov (public domain)
  launches       every 3 h     ll.thespacedevs.com (free tier: 15 requests an hour; we use about 1)
"""
from __future__ import annotations

import json
import re
import time
from datetime import datetime, timezone

import httpx

from .config import DATA

UA = {"User-Agent": "starlink-sky/0.1"}
SWPC = "https://services.swpc.noaa.gov/"
SW_FILES = {"kp": "products/noaa-planetary-k-index.json", "forecast": "products/noaa-planetary-k-index-forecast.json",
            "scales": "products/noaa-scales.json", "f107": "json/f107_cm_flux.json"}
SW_CACHE = DATA / "spaceweather.json"
SW_EVERY = 1800
LL = "https://ll.thespacedevs.com/2.3.0/launches/{}/?search=starlink&limit={}&mode=normal"
LL_CACHE = DATA / "launches.json"
LL_EVERY = 3 * 3600
G_WORDS = {0: "quiet", 1: "minor storm", 2: "moderate storm", 3: "strong storm", 4: "severe storm", 5: "extreme storm"}


def _age(path) -> float:
    return time.time() - path.stat().st_mtime if path.exists() else 1e12


def _save(path, data) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, separators=(",", ":")))
    tmp.replace(path)


def _ts(s: str | None) -> float | None:
    """ISO time to unix seconds; NOAA's stamps carry no zone and are UTC."""
    if not s:
        return None
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    return (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).timestamp()


# ---- space weather -------------------------------------------------------------------------
_sw_try = 0.0


def refresh_spaceweather() -> bool:
    global _sw_try
    if _age(SW_CACHE) < SW_EVERY or time.time() - _sw_try < 600:
        return False
    _sw_try = time.time()
    raw = {}
    try:
        with httpx.Client(headers=UA, timeout=30) as c:
            for k, path in SW_FILES.items():
                r = c.get(SWPC + path)
                r.raise_for_status()
                raw[k] = r.json()
    except Exception as exc:
        print(f"[feeds] space weather refresh failed ({exc})")
        return False
    _save(SW_CACHE, {"fetched_at": time.time(), **raw})
    return True


def spaceweather() -> dict | None:
    """Kp now and over the week, the 3-day forecast, NOAA's G/R/S scales and the Sun's radio flux."""
    try:
        raw = json.loads(SW_CACHE.read_text())
    except Exception:
        return None
    kp = [(t, float(r["Kp"])) for r in raw.get("kp", []) if (t := _ts(r.get("time_tag"))) is not None and r.get("Kp") is not None]
    fc = [(t, float(r["kp"]), r.get("observed"), r.get("noaa_scale")) for r in raw.get("forecast", [])
          if (t := _ts(r.get("time_tag"))) is not None and r.get("kp") is not None]
    now = time.time()
    future = [f for f in fc if f[2] != "observed" and f[0] > now - 3 * 3600]
    days: dict[str, float] = {}
    for t, k, _, _ in future:
        d = datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d")
        days[d] = max(days.get(d, 0.0), k)
    sc = raw.get("scales", {})
    scale = lambda key, k: int((sc.get(key, {}).get(k) or {}).get("Scale") or 0) if (sc.get(key, {}).get(k) or {}).get("Scale") not in (None, "") else None
    f107 = [r for r in raw.get("f107", []) if r.get("flux") is not None]
    mean90 = next((r["ninety_day_mean"] for r in f107 if r.get("ninety_day_mean")), None)
    k_now = kp[-1][1] if kp else None
    return {
        "fetched_at": raw.get("fetched_at"),
        "kp_now": k_now, "kp_time": kp[-1][0] if kp else None,
        "kp_max_24h": max((k for t, k in kp if t > now - 86400), default=None),
        "kp_week": [[round(t), k] for t, k in kp],
        "forecast": [{"date": d, "kp_max": round(k, 2), "g": g_of(k)} for d, k in sorted(days.items())][:3],
        "g_now": scale("0", "G"), "r_now": scale("0", "R"), "s_now": scale("0", "S"),
        "g_today": scale("1", "G"), "g_tomorrow": scale("2", "G"),
        "r_prob_minor": _int((sc.get("1", {}).get("R") or {}).get("MinorProb")),
        "f107": f107[0]["flux"] if f107 else None, "f107_90d": mean90,
        "level": G_WORDS[g_of(k_now)] if k_now is not None else None,
    }


def g_of(kp: float | None) -> int:
    """NOAA's G scale from Kp: G1 at Kp 5 ... G5 at Kp 9."""
    return 0 if kp is None or kp < 5 else min(5, int(kp) - 4)


def _int(x) -> int | None:
    try:
        return int(x)
    except (TypeError, ValueError):
        return None


# ---- launches ------------------------------------------------------------------------------------
_ll_try = 0.0


def refresh_launches() -> bool:
    global _ll_try
    if _age(LL_CACHE) < LL_EVERY or time.time() - _ll_try < 1800:
        return False
    _ll_try = time.time()
    try:
        with httpx.Client(headers=UA, timeout=30) as c:
            up = c.get(LL.format("upcoming", 6))
            up.raise_for_status()
            prev = c.get(LL.format("previous", 3))
            prev.raise_for_status()
            data = {"fetched_at": time.time(), "upcoming": up.json().get("results", []), "previous": prev.json().get("results", [])}
    except Exception as exc:          # 429 when over the free limit: keep the old copy
        print(f"[feeds] launch refresh failed ({exc})")
        return False
    _save(LL_CACHE, data)
    return True


def _launch(r: dict) -> dict:
    m = r.get("mission") or {}
    pad = r.get("pad") or {}
    n = re.search(r"(\d+)\s+(?:Starlink\s+)?satellites", m.get("description") or "")
    return {"name": m.get("name") or r.get("name"), "full_name": r.get("name"), "net": _ts(r.get("net")),
            "precision": (r.get("net_precision") or {}).get("name"),
            "status": (r.get("status") or {}).get("abbrev"), "status_text": (r.get("status") or {}).get("name"),
            "rocket": ((r.get("rocket") or {}).get("configuration") or {}).get("name"),
            "pad": pad.get("name"), "site": (pad.get("location") or {}).get("name"),
            "satellites": int(n.group(1)) if n else None, "designator": r.get("launch_designator"),
            "webcast_live": bool(r.get("webcast_live")), "probability": r.get("probability")}


def launches() -> dict | None:
    try:
        raw = json.loads(LL_CACHE.read_text())
    except Exception:
        return None
    now = time.time()
    up = [_launch(r) for r in raw.get("upcoming", [])]
    return {"fetched_at": raw.get("fetched_at"),
            "upcoming": [l for l in up if l["net"] is None or l["net"] > now - 3 * 3600],
            "previous": [_launch(r) for r in raw.get("previous", [])]}
