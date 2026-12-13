"""Sky Dome processor: map deltas -> phosphor trails -> beam tracks -> satellite lock + handoffs."""
from __future__ import annotations

import time
from collections import deque
from dataclasses import dataclass, field

import numpy as np

from .config import DATA
from .frame import FrameTransform, SkyGrid
from .orbits import OrbitEngine, enu_to_azel

CELLS_FILE = DATA / "sky_cells.npz"   # per-cell running mean of every value the dish wrote (survives resets)
CELL_MAX_N = 20            # after this many writes a cell's mean forgets old values (exponential)
TRAIL_TAU_S = 6.0          # phosphor decay time constant (~15 s visible)
TRACK_GAP_S = 5.0          # max gap between consecutive cells of one beam track
TRACK_DIST = 3.5           # max cell distance between consecutive cells of one track
TRACK_WINDOW = 12          # cells of the current track used for matching
CLEAR_MIN = 0.5            # only clear cells (value >= this) trace the beam
LOCK_MAX_ERR = 3.0         # deg: median track error allowed for a satellite lock
LOCK_MIN_GAP = 1.0         # deg: next-best satellite must be at least this much worse
LOCK_MIN_CELLS = 3
SLOT_S = 15.0              # Starlink reassigns satellites every 15 s ...
SLOT_PHASE_S = 12.0        # ... at :12/:27/:42/:57 past the minute (track starts cluster there)
SLOT_LATENCY_S = 1.0       # map cells land up to ~1 s after the beam passes


def slot_of(t: float) -> int:
    return int((t - SLOT_LATENCY_S - SLOT_PHASE_S) // SLOT_S)         # one or two cells fit almost any nearby satellite


@dataclass
class Event:
    t: float
    idx: int
    snr: float
    enu: np.ndarray


@dataclass
class Track:
    events: list = field(default_factory=list)
    sat_id: int | None = None        # NORAD id (stable across orbit reloads)
    slot: int = 0
    err_deg: float | None = None
    runner_up_deg: float | None = None

    @property
    def start(self) -> float:
        return self.events[0].t

    @property
    def end(self) -> float:
        return self.events[-1].t


class SkyProcessor:
    def __init__(self, orb: OrbitEngine, tf: FrameTransform | None):
        self.orb = orb
        self.tf = tf or FrameTransform()
        self.calibrated = tf is not None
        self.grid: SkyGrid | None = None
        self.n = 123
        self.max_theta = 80.0
        self.min_el = 10.0
        self.frame = "FRAME_UT"
        self.prev: np.ndarray | None = None
        self.prev_t: float | None = None
        self.trail: np.ndarray | None = None
        self.envelope: np.ndarray | None = None      # per-cell mean value (-1 = never observed)
        self.cell_sum: np.ndarray | None = None
        self.cell_n: np.ndarray | None = None
        self.snr: np.ndarray | None = None
        self.cell_enu: np.ndarray | None = None
        self.q: dict | None = None
        self.track: Track | None = None
        self.handoffs: deque = deque(maxlen=50)
        self.new_events: list[Event] = []
        self.total_events = 0
        self.handoff_count = 0
        self.last_locked: Track | None = None

    # A single write is a noisy obstruction reading: across the 2026-12-12 reset, 24 of 32 cells that
    # read <=0.3 came back >=0.9 (and 12 of 218 clear cells came back <=0.3). So each cell keeps the
    # mean of all its writes across reset epochs, not the best value ever seen.
    def _load_cells(self, size: int) -> bool:
        try:
            d = np.load(CELLS_FILE)
            if d["sum"].size != size:
                return False
            self.cell_sum, self.cell_n = d["sum"].astype(np.float32), d["n"].astype(np.float32)
            return True
        except Exception:
            return False

    def save_cells(self) -> None:
        if self.cell_n is not None:
            tmp = CELLS_FILE.with_name("sky_cells.tmp.npz")
            np.savez(tmp, sum=self.cell_sum, n=self.cell_n)
            tmp.replace(CELLS_FILE)

    def _add_write(self, idx: int, val: float) -> None:
        self.cell_sum[idx] += val
        self.cell_n[idx] += 1
        if self.cell_n[idx] > CELL_MAX_N:
            k = CELL_MAX_N / self.cell_n[idx]
            self.cell_sum[idx] *= k
            self.cell_n[idx] = CELL_MAX_N

    def _refresh_envelope(self) -> None:
        self.envelope = np.where(self.cell_n > 0, self.cell_sum / np.maximum(self.cell_n, 1), -1).astype(np.float32)

    def set_transform(self, tf: FrameTransform) -> None:
        self.tf = tf
        self.grid = None  # rebuilt on the next tick

    # ---- per tick -------------------------------------------------------
    def update(self, t: float, status: dict, omap: dict) -> None:
        self.n = int(omap.get("numRows", 123))
        self.max_theta = float(omap.get("maxThetaDeg", 80))
        self.min_el = float(omap.get("minElevationDeg", 10))
        self.frame = omap.get("mapReferenceFrame", "FRAME_UT")
        if self.grid is None or self.grid.n != self.n or self.grid.tf is not self.tf:
            self.grid = SkyGrid(self.tf, self.n, self.max_theta)
        self.q = status.get("ned2dishQuaternion")
        snr = np.asarray(omap["snr"], dtype=np.float32)
        self.snr = snr
        self.cell_enu = self.grid.enu(self.frame, self.q)

        if self.trail is None or self.trail.size != snr.size:
            self.trail = np.zeros_like(snr)
            if not self._load_cells(snr.size):
                self.cell_sum = np.zeros_like(snr)
                self.cell_n = np.zeros_like(snr)
            seed = (snr >= 0) & (self.cell_n == 0)   # cells written while the server was down
            self.cell_sum[seed] = snr[seed]
            self.cell_n[seed] = 1
            self._refresh_envelope()
        dt = 0.0 if self.prev_t is None else t - self.prev_t
        self.trail *= np.float32(np.exp(-dt / TRAIL_TAU_S))

        self.new_events = []
        if self.prev is not None and self.prev.size == snr.size:
            changed = np.nonzero(self.prev != snr)[0]
            t_mid = 0.5 * (self.prev_t + t)
            for idx in changed:
                if snr[idx] < 0:
                    continue
                self.trail[idx] = 1.0
                self._add_write(int(idx), float(snr[idx]))
                self.new_events.append(Event(t_mid, int(idx), float(snr[idx]), self.cell_enu[idx].copy()))
        self.prev, self.prev_t = snr, t
        if self.new_events:
            self._refresh_envelope()
        self.total_events += len(self.new_events)

        for ev in self.new_events:
            if ev.snr >= CLEAR_MIN:          # low-value cells arrive in bursts unrelated to the beam
                self._add_to_track(ev)
        if self.new_events and self.track is not None:
            self._match(self.track)

    def _add_to_track(self, ev: Event) -> None:
        tr = self.track
        if tr is not None:
            last = tr.events[-1]
            r0, c0 = divmod(last.idx, self.n)
            r1, c1 = divmod(ev.idx, self.n)
            same_slot = slot_of(ev.t) == tr.slot
            if same_slot and ev.t - last.t <= TRACK_GAP_S and np.hypot(r1 - r0, c1 - c0) <= TRACK_DIST:
                tr.events.append(ev)
                return
        self.track = Track(events=[ev], slot=slot_of(ev.t))

    def _on_lock(self, tr: Track) -> None:
        """Log a handoff when consecutive 15 s slots are locked to different satellites."""
        prev = self.last_locked
        if prev is not None and prev.slot == tr.slot - 1 and prev.sat_id != tr.sat_id:
            self.handoff_count += 1
            self.handoffs.append({
                "t": round(SLOT_PHASE_S + SLOT_LATENCY_S + tr.slot * SLOT_S, 2),
                "from_id": prev.sat_id, "from_name": self._name(prev.sat_id),
                "to_id": tr.sat_id, "to_name": self._name(tr.sat_id),
                "duration_s": round(prev.end - prev.start, 1), "err_deg": round(tr.err_deg, 2),
            })
        if prev is None or prev is not tr:
            self.last_locked = tr

    def _match(self, tr: Track) -> None:
        evs = tr.events[-TRACK_WINDOW:]
        times = [e.t + self.tf.time_offset_s for e in evs]
        enu_now, _, _, ok_now = self.orb.topocentric(times[-1])
        near = np.nonzero(ok_now[:, 0] & (enu_now[:, 0, 2] > 0.0) & self.orb.dishable)[0]
        if near.size == 0:
            return
        sat_enu, _, _, ok = self.orb.topocentric(times, idx=near)
        cells = np.stack([e.enu for e in evs])
        err = np.degrees(np.arccos(np.clip(np.einsum("sek,ek->se", sat_enu, cells), -1, 1)))
        err[~ok] = 180.0
        med = np.median(err, axis=1)
        order = np.argsort(med)
        best, second = float(med[order[0]]), float(med[order[1]]) if med.size > 1 else 180.0
        tr.err_deg, tr.runner_up_deg = best, second
        # only claim a lock when one satellite clearly explains the track
        if len(evs) >= LOCK_MIN_CELLS and best < LOCK_MAX_ERR and second - best >= LOCK_MIN_GAP:
            first = tr.sat_id is None
            tr.sat_id = int(self.orb.ids[near[order[0]]])
            if first:
                self._on_lock(tr)
        else:
            tr.sat_id = None

    def _name(self, norad: int | None) -> str | None:
        if norad is None:
            return None
        hits = np.flatnonzero(self.orb.ids == norad)
        return self.orb.names[int(hits[0])] if hits.size else str(norad)

    # ---- outputs --------------------------------------------------------
    def lock(self, now: float) -> dict | None:
        tr = self.track
        if tr is None or tr.sat_id is None or slot_of(now) != tr.slot:
            return None             # the dish switches satellites at every 15 s slot boundary
        hits = np.flatnonzero(self.orb.ids == tr.sat_id)
        if hits.size == 0:
            return None
        i = int(hits[0])
        enu, rng, alt, _ = self.orb.topocentric(now)
        az, el = enu_to_azel(enu[i, 0])
        return {"norad_id": int(self.orb.ids[i]), "name": self.orb.names[i],
                "az": round(float(az), 2), "el": round(float(el), 2),
                "range_km": round(float(rng[i, 0]), 1), "alt_km": round(float(alt[i, 0]), 1),
                "err_deg": round(tr.err_deg, 2), "runner_up_deg": round(tr.runner_up_deg, 2),
                "cells": len(tr.events),
                "since": round(tr.start, 2), "last_cell_age_s": round(now - tr.end, 1)}

    def beam(self, now: float, lock: dict | None) -> tuple[float, float] | None:
        """Best estimate of where the dish beam points right now (az, el)."""
        if lock is not None:
            return lock["az"], lock["el"]
        if self.track is not None and now - self.track.end < 8:
            az, el = enu_to_azel(self.track.events[-1].enu)
            return float(az), float(el)
        return None

    def cell_for(self, az: float, el: float) -> int | None:
        """Map cell the given sky direction falls in (nearest cell centre)."""
        if self.cell_enu is None:
            return None
        a, e = np.radians(az), np.radians(el)
        v = np.array([np.cos(e) * np.sin(a), np.cos(e) * np.cos(a), np.sin(e)])
        return int(np.argmax(self.cell_enu @ v))

    def azel(self) -> tuple[np.ndarray, np.ndarray]:
        return enu_to_azel(self.cell_enu)
