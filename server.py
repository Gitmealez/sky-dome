#!/usr/bin/env python3
"""Starlink Sky Dome + 4D Storm-Cell Scanner: FastAPI backend.

Run: ./start.sh (serve.py: loopback :8000 for this Mac, token-gated :8001 for Tailscale Serve)
"""
from __future__ import annotations

import asyncio
import gzip
import json
import time
from collections import deque
from contextlib import asynccontextmanager

import numpy as np
from urllib.parse import urlencode

import qrcode
import qrcode.image.svg
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from backend import dish, feedback, feeds, fleet, insights, others, passes, planes, radar, relay
from backend.alerts import Alerts
from backend.push import Push
from backend.config import DATA, WEB, settings
from backend.frame import FrameTransform, boresight_azel, load_calibration, save_calibration
from backend.history import History
from backend.orbits import OrbitEngine, azel_to_enu, enu_to_azel, gp_age_s
from backend.sky import SkyProcessor
from backend.storm import StormProcessor

RADAR_ZOOM = 10


RESETS_FILE = DATA / "map_resets.json"
SNAPSHOT_KEEP = 48


def _load_resets() -> list[dict]:
    try:
        return json.loads(RESETS_FILE.read_text())
    except Exception:
        return []


class State:
    def __init__(self):
        self.orb = OrbitEngine()
        self.calib = load_calibration()
        self.sky = SkyProcessor(self.orb, self.calib)
        self.storm = StormProcessor()
        self.hist = History()
        self.clients: set[WebSocket] = set()
        self.overhead_busy = False
        self.status: dict = {}
        self.frames = 0
        self.last_ok = 0.0
        self.last_error: str | None = None
        self.visible: list[dict] = []
        self.visible_t = 0.0
        self.last_frame: dict | None = None
        self.handoffs_seen = 0
        self.map_resets: list[dict] = _load_resets()
        self.clear_times: deque = deque(maxlen=20000)   # times of new clear beam cells
        self.started = time.time()
        self.tonight: dict | None = None       # cached pass prediction (recomputed every 30 min)
        self.push = Push()
        self.alerts = Alerts(self.push)
        self.fleet: fleet.Fleet | None = None     # the whole constellation (rebuilt after each orbit refresh)
        self.fleet_json: bytes | None = None
        self.fleet_gz: bytes | None = None
        self.fleet_summary: dict | None = None
        self.fleet_mtime = 0.0
        self.planes = planes.from_env(settings.lat, settings.lon, settings.alt_m)   # USB ADS-B receiver, if any
        self.relay = relay.from_env(settings.lat, settings.lon)   # public live-demo feed, off unless .env sets it
        self.feedback = feedback.from_env()     # app feedback waiting on the relay (same RELAY_URL/RELAY_KEY)
        self.others = others.Others()           # stations, Hubble, Kuiper, OneWeb: never in self.orb (the lock matcher's)
        self.others_visible: list[dict] = []
        self.others_json: bytes | None = None


S = State()


def geo_arc() -> list[list[float]]:
    from backend.orbits import _ecef_to_enu_matrix, _observer_ecef
    lon = np.radians(np.arange(-180, 180, 1.0))
    r = 42164.0
    g = np.stack([r * np.cos(lon), r * np.sin(lon), np.zeros_like(lon)], 1) - \
        _observer_ecef(settings.lat, settings.lon, settings.alt_m / 1000)
    e = g @ _ecef_to_enu_matrix(settings.lat, settings.lon).T
    e /= np.linalg.norm(e, axis=1)[:, None]
    az, el = enu_to_azel(e)
    pts = sorted((float(a), float(b)) for a, b in zip(az, el) if b > 0)
    return [[round(a, 2), round(b, 2)] for a, b in pts]


def dish_summary(st: dict) -> dict:
    a = st.get("alignmentStats", {})
    g = st.get("gpsStats", {})
    q = st.get("ned2dishQuaternion")
    return {
        "az": st.get("boresightAzimuthDeg"), "el": st.get("boresightElevationDeg"),
        "tilt": a.get("tiltAngleDeg"), "attitude_unc": a.get("attitudeUncertaintyDeg"),
        "attitude_state": a.get("attitudeEstimationState"),
        "desired_az": a.get("desiredBoresightAzimuthDeg"), "desired_el": a.get("desiredBoresightElevationDeg"),
        "gps_sats": g.get("gpsSats"), "gps_valid": g.get("gpsValid"),
        "signal_quality": st.get("signalQuality"), "snr_above_floor": st.get("isSnrAboveNoiseFloor"),
        "obstructed_frac": st.get("obstructionStats", {}).get("fractionObstructed"),
        "disablement": st.get("disablementCode"), "quaternion": q,
        "uptime_s": st.get("deviceState", {}).get("uptimeS"),
        "software": st.get("deviceInfo", {}).get("softwareVersion"),
    }


async def tick() -> None:
    st, omap = await asyncio.gather(dish.astatus(), dish.aobstruction_map())
    t = time.time()
    S.status, S.last_ok, S.last_error = st, t, None
    S.frames += 1
    sky, storm = S.sky, S.storm

    await asyncio.to_thread(sky.update, t, st, omap)
    S.clear_times.extend(e.t for e in sky.new_events if e.snr >= 0.5)
    lock = await asyncio.to_thread(sky.lock, t)
    beam = sky.beam(t, lock)
    sq = st.get("signalQuality")
    cidx = sky.cell_for(*beam) if beam else None
    sample = storm.update(t, sq, beam, cidx, float(sky.envelope[cidx]) if cidx is not None else None)

    az, el = sky.azel()
    cell_fade = storm.cell_fade(sky.snr, sky.envelope, el)
    show = np.nonzero((sky.trail > 0.03) | (cell_fade > 0.05))[0]
    cells = [[int(i), round(float(sky.snr[i]), 2), round(float(cell_fade[i]), 3),
              round(float(sky.trail[i]), 3), round(float(az[i]), 2), round(float(el[i]), 2)] for i in show]

    if t - S.visible_t >= 2.0:
        S.visible = await asyncio.to_thread(S.orb.visible, t)
        S.others_visible = await asyncio.to_thread(S.others.visible, t)
        S.visible_t = t

    await asyncio.to_thread(S.planes.read, t, bool(S.clients), S.alerts.state["prefs"]["overhead"])
    if S.planes.circling and S.alerts.state["prefs"]["overhead"]:
        asyncio.create_task(overhead_alert(list(S.planes.circling)))

    # persist
    S.hist.add_tick(t, sq, beam, sample, lock)
    S.hist.add_events([(round(e.t, 2), e.idx, e.snr, round(float(az[e.idx]), 2), round(float(el[e.idx]), 2))
                       for e in sky.new_events])
    hand = list(sky.handoffs)
    new_h = min(sky.handoff_count - S.handoffs_seen, len(hand))
    for h in hand[len(hand) - new_h:] if new_h > 0 else []:
        S.hist.add_handoff(h)
    S.handoffs_seen = sky.handoff_count
    S.hist.commit_and_prune()

    bz, be = boresight_azel(st["ned2dishQuaternion"], S.sky.tf.quat) if st.get("ned2dishQuaternion") else (None, None)
    frame = {
        "type": "frame", "t": round(t, 2),
        "dish": dish_summary(st) | {"q_bore_az": bz, "q_bore_el": be},
        "lock": lock,
        "beam": {"az": round(beam[0], 2), "el": round(beam[1], 2)} if beam else None,
        "cells": cells,
        "new_events": [[round(e.t, 2), e.idx, e.snr, round(float(az[e.idx]), 2), round(float(el[e.idx]), 2)]
                       for e in sky.new_events],
        "storm": {"sample": sample, "max_fade": round(storm.max_fade(), 3), "baseline": storm.status()},
        "handoffs": hand[-8:],
        "sats_t": round(S.visible_t, 2),
        "frame_tf": S.sky.tf.key,
        "map": {"frame": sky.frame, "observed": int((sky.snr >= 0).sum()), "events_total": sky.total_events},
    }
    frame["planes_rx"] = S.planes.status()
    if S.planes.planes:
        frame["planes"] = S.planes.planes      # fields: backend.planes.FIELDS
    if S.frames % 2 == 1 or S.last_frame is None:
        frame["sats"] = S.visible
        frame["others"] = S.others_visible
    S.last_frame = frame
    await broadcast(frame)
    if S.relay:
        try:
            S.relay.feed(t, True, sq, lock, hand, S.fleet_gz, beam, S.visible)
        except Exception as exc:   # the live-demo feed never disturbs the dome
            S.relay.state["last_error"] = type(exc).__name__


async def broadcast(msg: dict) -> None:
    if not S.clients:
        return
    data = json.dumps(msg, separators=(",", ":"))
    dead = []
    for ws in list(S.clients):
        try:
            await ws.send_text(data)
        except Exception:
            dead.append(ws)
    for ws in dead:
        S.clients.discard(ws)


async def poller() -> None:
    backoff = settings.poll_interval_s
    while True:
        t0 = time.monotonic()
        try:
            await tick()
            backoff = settings.poll_interval_s
        except Exception as exc:  # dish timeouts, transient gRPC errors: keep going
            S.last_error = f"{type(exc).__name__}: {exc}"[:300]
            backoff = min(10.0, backoff * 1.5)
            if S.relay:
                try:
                    S.relay.feed(time.time(), False, None, None, [], None)
                except Exception:
                    pass
            await broadcast({"type": "status", "t": time.time(), "dish_ok": False, "error": S.last_error})
        await asyncio.sleep(max(0.05, backoff - (time.monotonic() - t0)))


async def cells_saver() -> None:
    while True:
        await asyncio.sleep(300)
        try:
            await asyncio.to_thread(S.sky.save_cells)
        except Exception as exc:
            print("[sky] cell stats save failed:", exc)


async def tonight_refresher() -> None:
    """Visible passes for the next 24 h (1-2 s of numpy in a thread), plus the daily blocked-sky summary."""
    await asyncio.sleep(20)
    while True:
        try:
            S.tonight = await asyncio.to_thread(passes.predict, S.orb)
        except Exception as exc:
            print("[tonight] prediction failed:", exc)
        try:
            await asyncio.to_thread(insights.record_daily, S.sky)
        except Exception as exc:
            print("[skyline] daily summary failed:", exc)
        try:
            await asyncio.to_thread(S.others.predict)
        except Exception as exc:
            print("[others] passes failed:", exc)
        try:
            await asyncio.to_thread(fleet.record_alt, S.orb)
        except Exception as exc:
            print("[fleet] altitude log failed:", exc)
        await asyncio.sleep(1800)


async def overhead_alert(circling: list[dict]) -> None:
    if S.overhead_busy:
        return
    S.overhead_busy = True
    try:
        await asyncio.to_thread(S.alerts.check_overhead, circling)      # a push blocks: never in the frame loop
    except Exception as exc:
        print("[alerts] overhead failed:", exc)
    finally:
        S.overhead_busy = False


async def alert_checker() -> None:
    await asyncio.sleep(30)
    while True:
        try:
            storm = {"baseline_mode": S.storm.status()["mode"], "max_fade": S.storm.max_fade()}
            try:
                growth = await asyncio.to_thread(insights.week_growth, S.sky)
            except Exception:              # never let the skyline check stop the offline/train alerts
                growth = None
            await asyncio.to_thread(S.alerts.check, last_ok=S.last_ok, tonight=S.tonight, growth=growth, storm=storm,
                                    stations=list(S.others.passes))
        except Exception as exc:
            print("[alerts] check failed:", exc)
        await asyncio.sleep(60)


async def snapshot_map(reason: str) -> str:
    """Save the dish's raw obstruction map + our per-cell means before anything destructive."""
    raw = await dish.aobstruction_map()
    snap_dir = DATA / "map_snapshots"
    snap_dir.mkdir(exist_ok=True)
    path = snap_dir / f"map_{time.strftime('%Y%m%d-%H%M%S')}.json"
    path.write_text(json.dumps({"t": time.time(), "reason": reason, "map": raw,
                                "envelope": S.sky.envelope.tolist() if S.sky.envelope is not None else None,
                                "status": S.status}))
    await asyncio.to_thread(S.sky.save_cells)
    for stale in sorted(snap_dir.glob("map_*.json"))[:-SNAPSHOT_KEEP]:   # ~150 KB each
        stale.unlink()
    return str(path)


async def reset_map(reason: str) -> dict:
    snap = await snapshot_map(reason)
    before = int((S.sky.snr >= 0).sum()) if S.sky.snr is not None else None
    resp = await dish.aclear_obstruction_map()
    S.map_resets.append({"t": time.time(), "reason": reason, "snapshot": snap, "observed_before": before})
    RESETS_FILE.write_text(json.dumps(S.map_resets[-50:]))
    return {"ok": True, "snapshot": snap, "observed_before": before, "dish_response": resp}


def clear_rate_per_min(window_s: float = 1800) -> float | None:
    now = time.time()
    if now - S.started < window_s:
        return None                      # not enough uptime to judge
    return sum(1 for t in S.clear_times if t > now - window_s) / (window_s / 60)


async def auto_resetter() -> None:
    while True:
        await asyncio.sleep(60)
        if not settings.auto_map_reset:
            continue
        rate = clear_rate_per_min()
        last = S.map_resets[-1]["t"] if S.map_resets else 0
        if rate is not None and rate < settings.auto_map_reset_min_rate and \
                time.time() - last > settings.auto_map_reset_min_hours * 3600:
            try:
                r = await reset_map(f"auto: {rate:.1f} clear cells/min")
                print(f"[sky] auto map reset ({rate:.1f}/min), snapshot {r['snapshot']}")
            except Exception as exc:
                print("[sky] auto map reset failed:", exc)


def build_others() -> None:
    o = S.others
    if o.orb.sats is None:
        return
    el = fleet.circular(o.orb, time.time())
    body = {k: v for k, v in el.items() if k != "sel"} | {"group": [o.orb.group[i] for i in el["sel"]],
                                                          "label": [others.NAMED.get(int(o.orb.ids[i])) for i in el["sel"]]}
    S.others_json = gzip.compress(json.dumps(body, separators=(",", ":")).encode(), 6)
    o.predict()


def build_fleet() -> None:
    f = fleet.Fleet(S.orb)
    body = json.dumps(f.payload(), separators=(",", ":")).encode()
    summary = f.summary()
    S.fleet, S.fleet_json, S.fleet_gz, S.fleet_summary = f, body, gzip.compress(body, 6), summary
    S.fleet_mtime = S.orb.loaded_mtime


async def orbit_refresher() -> None:
    while True:
        try:
            await asyncio.to_thread(S.orb.load, True)
        except Exception as exc:
            print("[orbits] load failed:", exc)
        try:                       # stations, Hubble, Kuiper, OneWeb: each group at most every 12 h
            await asyncio.to_thread(others.refresh)
            if await asyncio.to_thread(S.others.load) or S.others_json is None:
                await asyncio.to_thread(build_others)
        except Exception as exc:
            print("[others] refresh failed:", exc)
        try:                       # catalogue at most daily; the fleet whenever new elements arrive
            new_cat = await asyncio.to_thread(fleet.refresh_satcat)
            if new_cat or S.orb.loaded_mtime != S.fleet_mtime or (S.fleet and time.time() - S.fleet.t0 > 3 * 3600):
                await asyncio.to_thread(build_fleet)
        except Exception as exc:
            print("[fleet] build failed:", exc)
        await asyncio.sleep(600)


async def feeds_refresher() -> None:
    """Space weather (30 min) and launches (3 h): each refresh checks its own cache age."""
    await asyncio.sleep(15)
    while True:
        for fn in (feeds.refresh_spaceweather, feeds.refresh_launches):
            try:
                await asyncio.to_thread(fn)
            except Exception as exc:
                print(f"[feeds] {fn.__name__} failed:", exc)
        await asyncio.sleep(600)


async def feedback_collector() -> None:
    await asyncio.sleep(20)
    while True:
        try:
            await asyncio.to_thread(S.feedback.poll)
        except Exception as exc:
            print("[feedback] poll failed:", exc)
        await asyncio.sleep(feedback.POLL_EVERY_S)


@asynccontextmanager
async def lifespan(app: FastAPI):
    await asyncio.to_thread(S.orb.load, True)
    tasks = [asyncio.create_task(poller()), asyncio.create_task(orbit_refresher()),
             asyncio.create_task(cells_saver()), asyncio.create_task(auto_resetter()),
             asyncio.create_task(tonight_refresher()), asyncio.create_task(alert_checker()),
             asyncio.create_task(feeds_refresher())]
    if S.feedback:
        tasks.append(asyncio.create_task(feedback_collector()))
    yield
    for t in tasks:
        t.cancel()
    S.sky.save_cells()


app = FastAPI(title="Starlink Sky Dome", lifespan=lifespan)


@app.middleware("http")
async def revalidate_static(request: Request, call_next):
    """Page files must revalidate (ETag) on every load, so the phone never pairs new HTML with an old script."""
    resp = await call_next(request)
    if not request.url.path.startswith("/api/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


# ---- API ---------------------------------------------------------------------------------
@app.get("/api/health")
def health():
    now = time.time()
    meta = S.sky.tf.meta if S.calib else {}
    return {
        "dish_reachable": now - S.last_ok < 10,
        "last_frame_age_s": round(now - S.last_ok, 1) if S.last_ok else None,
        "frames": S.frames, "last_error": S.last_error,
        "tle_age_h": round(gp_age_s() / 3600, 2) if gp_age_s() is not None else None,
        "satellites_loaded": S.orb.count,
        "satellites_overhead": len(S.visible),
        "frame_calibration": {"loaded": S.calib is not None, "transform": S.sky.tf.key,
                              "median_err_deg": meta.get("median_err_deg"), "passed": meta.get("passed"),
                              "time_offset_s": S.sky.tf.time_offset_s},
        "baseline": S.storm.status(),
        "planes": S.planes.status(),
        "relay": S.relay.status() if S.relay else {"on": False},
        "feedback": S.feedback.status() if S.feedback else {"on": False},
        "map_events_total": S.sky.total_events,
        "map_observed_now": int((S.sky.snr >= 0).sum()) if S.sky.snr is not None else None,
        "map_resets": S.map_resets[-5:],
        "clear_cells_per_min_30m": clear_rate_per_min(),
        "auto_map_reset": {"enabled": settings.auto_map_reset, "min_rate": settings.auto_map_reset_min_rate,
                           "min_hours": settings.auto_map_reset_min_hours},
        "lock": S.last_frame.get("lock") if S.last_frame else None,
        "location": {"lat": settings.lat, "lon": settings.lon},
    }


@app.get("/api/meta")
def meta():
    return {
        "lat": settings.lat, "lon": settings.lon, "min_el": S.sky.min_el,
        "geo_arc": geo_arc(),
        "radar": radar.tile_grid(settings.lat, settings.lon, RADAR_ZOOM),
        "frame": {"key": S.sky.tf.key, "rot": S.sky.tf.rot, "flip": S.sky.tf.flip,
                  "radial": S.sky.tf.radial, "quat": S.sky.tf.quat, "meta": S.sky.tf.meta,
                  "calibrated": S.calib is not None},
        "grid": S.sky.n,
    }


@app.get("/api/skymap")
def skymap():
    """All observed cells with sky position (for the obstruction overlay)."""
    sky = S.sky
    if sky.snr is None:
        return {"cells": []}
    az, el = sky.azel()
    obs = np.nonzero(sky.envelope >= 0)[0]       # ever observed (per-cell mean): survives dish map resets
    return {"t": time.time(), "cells": [[int(i), round(float(sky.snr[i]), 2), round(float(sky.envelope[i]), 2),
                                          round(float(az[i]), 2), round(float(el[i]), 2)] for i in obs]}


@app.get("/api/history")
def history(minutes: float = 120):
    return S.hist.query(max(1.0, min(minutes, 360.0)))


@app.get("/api/skyline")
def skyline():
    return insights.skyline(S.sky)


@app.get("/api/fingerprint")
def fingerprint(hours: float = 24):
    names = dict(zip(S.orb.ids.tolist(), S.orb.names))
    return insights.fingerprint(S.hist, names, max(1.0, min(hours, 168.0)))


@app.get("/api/tonight")
def tonight():
    if S.tonight is None:
        return JSONResponse({"pending": True}, status_code=202)
    now = time.time()
    t = S.tonight
    return t | {"events": [e for e in t["events"] if e["end"] >= now],
                "faint": [e for e in t["faint"] if e["end"] >= now], "now": now}


@app.get("/api/constellation")
def constellation(request: Request):
    """Every Starlink as circular elements, plus shells and life stages, for the Earth view."""
    if S.fleet_json is None:
        return JSONResponse({"pending": True}, status_code=202)
    if "gzip" in request.headers.get("accept-encoding", ""):
        return Response(S.fleet_gz, media_type="application/json", headers={"Content-Encoding": "gzip", "Vary": "Accept-Encoding"})
    return Response(S.fleet_json, media_type="application/json")


@app.get("/api/fleet")
def fleet_summary():
    if S.fleet_summary is None:
        return JSONResponse({"pending": True}, status_code=202)
    return S.fleet_summary


@app.get("/api/sat/{norad}")
def sat_story(norad: int):
    if S.fleet is None:
        return JSONResponse({"pending": True}, status_code=202)
    st = S.fleet.story(norad)
    if st is None:
        return JSONResponse({"detail": "unknown satellite"}, status_code=404)
    return st


@app.get("/api/others")
def others_summary():
    """Passes of the ISS, Tiangong and Hubble over the dish, and how big the other constellations are."""
    now = time.time()
    return {"passes": [p for p in S.others.passes if p["end"] >= now], "counts": S.others.counts(), "labels": S.others.labels()}


@app.get("/api/sky_at")
def sky_at(t: float):
    """The sky over the dish at a time in the next 12 hours (the page's time slider): every Starlink above
    the dish's lowest angle, where it is 20 s later (so the page can draw which way it moves), and whether
    it is sunlit; plus the stations and Hubble. No coordinates in the reply."""
    now = time.time()
    t = min(max(float(t), now), now + 12 * 3600)
    if S.orb.sats is None:
        return {"t": t, "sats": [], "others": []}
    ts = np.array([t, t + 20.0])
    enu, _, _, ok = S.orb.topocentric(ts)
    az = np.degrees(np.arctan2(enu[..., 0], enu[..., 1])) % 360
    el = np.degrees(np.arcsin(np.clip(enu[..., 2], -1, 1)))
    sel = np.where(ok[:, 0] & (el[:, 0] >= settings.min_el_deg))[0]
    jd, fr = passes.jd_parts(ts[:1])
    _, r, _ = S.orb.sats.sgp4(jd, fr)                                   # TEME km, (S,1,3)
    sun = passes.sun_eci(ts[:1])[None, :, :]
    d = np.sum(r * sun, axis=-1)
    lit = ((d > 0) | (np.linalg.norm(r - d[..., None] * sun, axis=-1) > passes.R_SHADOW_KM))[:, 0]
    sun_el = float(passes.sun_elevation(S.orb, ts[:1])[0])
    rows = [[int(S.orb.ids[i]), S.orb.names[i], round(float(az[i, 0]), 2), round(float(el[i, 0]), 2),
             round(float(az[i, 1]), 2), round(float(el[i, 1]), 2), bool(lit[i])] for i in sel]
    oth = [[o["norad_id"], o["name"], round(o["az"], 2), round(o["el"], 2), o.get("group"), o.get("label")]
           for o in S.others.visible(t)]
    return {"t": t, "sun_el": round(sun_el, 1), "dark": sun_el < passes.DARK_SUN_EL, "sats": rows, "others": oth}


@app.get("/api/others/elements")
def others_elements():
    if S.others_json is None:
        return JSONResponse({"pending": True}, status_code=202)
    return Response(S.others_json, media_type="application/json", headers={"Content-Encoding": "gzip"})


@app.get("/api/spaceweather")
def spaceweather():
    sw = feeds.spaceweather()
    return sw if sw else JSONResponse({"pending": True}, status_code=202)


@app.get("/api/launches")
def launches():
    ll = feeds.launches()
    if not ll:
        return JSONResponse({"pending": True}, status_code=202)
    fresh = {e.get("launch") for e in (S.tonight or {}).get("events", []) if e.get("kind") == "train" and e.get("fresh")}
    nxt = {}
    for e in (S.tonight or {}).get("events", []):
        if e.get("kind") == "train" and e["end"] >= time.time():
            nxt.setdefault(e.get("launch"), e["start"])
    for l in ll["previous"]:                # a launch whose train crosses your dark sky soon: say when
        d = (l.get("designator") or "")[:8]
        l["train_tonight"] = nxt.get(d) if d in fresh or d in nxt else None
        if S.fleet and d:
            l["in_orbit"] = sum(1 for x in S.fleet.lid if x == d)
    return ll


_blk = [0.0, None]


def _blocked_pct():
    if time.time() - _blk[0] > 300:
        try:
            _blk[:] = [time.time(), insights.summary(S.sky).get("blocked_pct")]
        except Exception:
            _blk[0] = time.time()
    return _blk[1]


@app.get("/api/widget")
def widget():
    """What the iPhone widget shows, small enough for its refresh budget. No coordinates."""
    now = time.time()
    lock = (S.last_frame or {}).get("lock")
    ev = []
    for e in (S.tonight or {}).get("events", []):
        if e["end"] < now or e.get("duration_min", 1) <= 0:
            continue
        kind = "train" if e["kind"] == "train" else "low" if e["kind"] == "low" else "pass"
        ev.append({"start": e["start"], "end": e["end"], "kind": kind, "fresh": bool(e.get("fresh")),
                   "name": (("Launch train" if e.get("fresh") else "Satellite string") if kind == "train" else (e.get("names") or ["Starlink"])[0]),
                   "max_el": e["max_el"], "from": e["from"], "to": e["to"]})
    for p in S.others.passes:
        if p.get("eye") and p["end"] >= now and p["start"] < now + 24 * 3600:   # stations are predicted 2 days out
            ev.append({"start": p["start"], "end": p["end"], "kind": "station", "fresh": False, "name": p["name"],
                       "max_el": p["max_el"], "from": p["from"], "to": p["to"]})
    ev.sort(key=lambda e: e["start"])   # time order: the widget takes the first as "next" and times its refreshes by these
    ll = feeds.launches() or {}
    nl = next((l for l in ll.get("upcoming", []) if l.get("net") and l["net"] > now - 1800), None)
    st = S.status or {}
    return {
        "t": now,
        "dish_online": now - S.last_ok < 10,
        "lock": {"name": lock["name"], "el": round(lock["el"]), "dir": passes.compass(lock["az"])}
                if lock and lock.get("name") and lock.get("az") is not None and lock.get("el") is not None else None,
        "overhead": len(S.visible),
        "blocked_pct": _blocked_pct(),     # the same number as Trees & roof (the dish's own figure counts time, not sky)
        "signal": st.get("signalQuality"),
        "next": ev[:6],
        "launch": {"name": nl["name"], "net": nl["net"], "exact": nl.get("precision") in ("Second", "Minute", "Hour"),
                   "satellites": nl.get("satellites")} if nl else None,
    }


class PushRegistration(BaseModel):
    token: str
    topic: str
    env: str


@app.post("/api/push/register")
def push_register(reg: PushRegistration, request: Request):
    """The iPhone app's device token. Tailnet port only (it carries the pairing key); never the open local port."""
    server = request.scope.get("server")
    if not server or server[1] != settings.remote_port:
        return JSONResponse({"detail": "register through the paired app"}, status_code=403)
    try:
        S.push.register(reg.token, reg.topic, reg.env)
    except ValueError:
        return JSONResponse({"detail": "bad registration"}, status_code=400)
    return {"ok": True, "push": S.push.config()}


@app.get("/api/alerts")
def alerts():
    return {"prefs": S.alerts.prefs(), "push": S.push.config(), "log": S.alerts.log(30)}


@app.post("/api/alerts/prefs")
def alerts_prefs(prefs: dict):
    return {"prefs": S.alerts.set_prefs(prefs)}


@app.post("/api/alerts/test")
async def alerts_test():
    row = await asyncio.to_thread(S.alerts.fire, "test", f"test-{int(time.time())}", "Sky Dome test",
                                  "Alerts reach this phone. You'll hear from the dish when something's worth a look.")
    return {"row": row}


@app.get("/api/pair")
async def pair(request: Request):
    """Pairing link + QR for the iPhone app. Local listener only: never served on the tailnet port."""
    if (request.scope.get("server") or (None, None))[1] != settings.local_port:
        return JSONResponse({"detail": "Not Found"}, status_code=404)
    if not settings.sky_token or not settings.public_url:
        return JSONResponse({"ok": False, "detail": "set SKY_TOKEN and PUBLIC_URL in .env"}, status_code=503)
    link = "skydome://pair?" + urlencode({"url": settings.public_url, "token": settings.sky_token})
    svg = qrcode.make(link, image_factory=qrcode.image.svg.SvgPathImage, box_size=6, border=2).to_string(encoding="unicode")
    return JSONResponse({"ok": True, "link": link, "url": settings.public_url, "qr_svg": svg},
                        headers={"Cache-Control": "no-store"})


@app.post("/api/map/reset")
async def map_reset():
    """Snapshot, then clear the dish's obstruction map so new beam tracks appear again."""
    return await reset_map("manual")


@app.post("/api/calibrate")
def calibrate():
    return {"ok": True, "baseline": S.storm.calibrate()}


class FrameOverride(BaseModel):
    rot: int
    flip: bool
    save: bool = False


@app.post("/api/frame")
def set_frame(body: FrameOverride):
    base = S.sky.tf
    tf = FrameTransform(rot=body.rot % 4, flip=body.flip, radial=base.radial, quat=base.quat,
                        time_offset_s=base.time_offset_s, meta=dict(base.meta, manual_override=True))
    S.sky.set_transform(tf)
    if body.save:
        save_calibration(tf)
    return {"ok": True, "transform": tf.key, "saved": body.save}


@app.get("/api/radar/{z}/{x}/{y}.png")
async def radar_tile(z: int, x: int, y: int, age: int = 0):
    png, src = await radar.tile(z, x, y, age)
    return Response(png, media_type="image/png",
                    headers={"Cache-Control": "public, max-age=120", "X-Radar-Source": src})


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    S.clients.add(ws)
    try:
        if S.last_frame:
            await ws.send_text(json.dumps(S.last_frame | {"sats": S.visible, "others": S.others_visible}, separators=(",", ":")))
        while True:
            await ws.receive_text()      # keepalive / ignore client messages
    except WebSocketDisconnect:
        pass
    finally:
        S.clients.discard(ws)


# ---- static frontend -----------------------------------------------------------------------
@app.get("/")
def index():
    return FileResponse(WEB / "index.html")


app.mount("/", StaticFiles(directory=WEB), name="web")
