"""Keyless NEXRAD base-reflectivity tile proxy (Iowa Environmental Mesonet) with RainViewer fallback."""
from __future__ import annotations

import math
import time

import httpx

IEM = "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/{layer}/{z}/{x}/{y}.png"
RAINVIEWER_INDEX = "https://api.rainviewer.com/public/weather-maps.json"
TTL_S = 300
UA = {"User-Agent": "starlink-sky/0.1"}

_cache: dict[tuple, tuple[float, bytes]] = {}
_rv: dict = {"t": 0.0, "data": None}
_client: httpx.AsyncClient | None = None

# 1x1 transparent PNG for "no data"
BLANK = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082")


def client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(timeout=10, headers=UA, follow_redirects=True)
    return _client


def iem_layer(age_min: int) -> str:
    age = max(0, min(50, int(round(age_min / 5.0)) * 5))
    return "nexrad-n0q-900913" if age == 0 else f"nexrad-n0q-900913-m{age:02d}m"


async def _rainviewer(z: int, x: int, y: int, age_min: int) -> bytes | None:
    if time.time() - _rv["t"] > 300 or _rv["data"] is None:
        r = await client().get(RAINVIEWER_INDEX)
        r.raise_for_status()
        _rv.update(t=time.time(), data=r.json())
    d = _rv["data"]
    frames = d.get("radar", {}).get("past", [])
    if not frames:
        return None
    target = time.time() - age_min * 60
    fr = min(frames, key=lambda f: abs(f["time"] - target))
    url = f"{d['host']}{fr['path']}/256/{z}/{x}/{y}/2/1_1.png"
    r = await client().get(url)
    return r.content if r.status_code == 200 else None


async def tile(z: int, x: int, y: int, age_min: int = 0) -> tuple[bytes, str]:
    """Returns (png_bytes, source)."""
    layer = iem_layer(age_min)
    key = (layer, z, x, y)
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < TTL_S:
        return hit[1], "iem-cache"
    try:
        r = await client().get(IEM.format(layer=layer, z=z, x=x, y=y))
        if r.status_code == 200 and r.content[:4] == b"\x89PNG":
            _cache[key] = (time.time(), r.content)
            _prune()
            return r.content, "iem"
    except Exception:
        pass
    try:
        png = await _rainviewer(z, x, y, age_min)
        if png:
            _cache[key] = (time.time(), png)
            return png, "rainviewer"
    except Exception:
        pass
    if hit:
        return hit[1], "iem-stale"
    return BLANK, "none"


def _prune():
    if len(_cache) > 2000:
        now = time.time()
        for k in [k for k, (t, _) in _cache.items() if now - t > TTL_S]:
            _cache.pop(k, None)


def tile_grid(lat: float, lon: float, z: int) -> dict:
    """Center tile + fractional position of (lat, lon) inside it, and ground size of one tile."""
    n = 2 ** z
    xf = (lon + 180.0) / 360.0 * n
    lat_r = math.radians(lat)
    yf = (1 - math.log(math.tan(lat_r) + 1 / math.cos(lat_r)) / math.pi) / 2 * n
    tile_km = 40075.016686 * math.cos(lat_r) / n
    return {"z": z, "x": int(xf), "y": int(yf), "fx": xf - int(xf), "fy": yf - int(yf), "tile_km": tile_km}
