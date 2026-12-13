"""4D Storm-Cell processor.

signalQuality dips in clear weather whenever the beam crosses trees or rooflines (measured: 15-30%
of samples below 0.9 with no rain, concentrated where obstructed map cells are written). So the
fade is only attributed to weather while the beam is in a cell the map knows is clear:
  * beam fade: live signalQuality vs a long-run clear-sky reference that excludes the last
    10 minutes; skipped (flagged "obstructed") in non-clear cells;
  * cell fade: per-cell drop of the obstruction map below that cell's long-run mean value.
Both are slant-path normalized: norm_fade = max(0, baseline - live) * sin(elevation).
"""
from __future__ import annotations

import json
import math
import time
from collections import deque

import numpy as np

from .config import DATA

BASELINE_FILE = DATA / "clear_sky_baseline.json"
CLEAR_CELL = 0.9              # cell mean at/above this = known clear line of sight
REF_EXCLUDE_S = 600           # newest samples excluded from the reference (storm can't self-baseline)
REF_MIN_SAMPLES = 120
SMOOTH_S = 60                 # rolling-median window for the reported fade         # map-clear samples needed before the learned reference replaces the prior


class StormProcessor:
    """Fade = clear-sky reference minus live signalQuality, only while the beam is in a map-clear cell.

    The reference is the 95th percentile of signalQuality measured in map-clear cells, EXCLUDING the
    last REF_EXCLUDE_S seconds, so a passing storm cannot become its own baseline. Before enough
    history exists the prior 1.0 is used (signalQuality is normalized; clear cells read 1.0 ~85% of
    the time in the day-one captures)."""

    def __init__(self, n: int = 123):
        self.n = n
        self.recent_sq: deque = deque(maxlen=1800)       # any direction, ~30 min
        self.clear_ref: deque = deque(maxlen=6 * 3600)   # (t, sq) in map-clear cells, ~6 h
        self.samples: deque = deque(maxlen=3600)
        self.manual: dict | None = None
        self.last_t: float | None = None
        self.obstructed_skips = 0
        if BASELINE_FILE.exists():
            try:
                d = json.loads(BASELINE_FILE.read_text())
                if "global" in d:
                    self.manual = d
            except Exception:
                self.manual = None

    # ---- baseline --------------------------------------------------------
    def reference(self, now: float) -> tuple[float, str]:
        if self.manual:
            return float(self.manual["global"]), "manual"
        old = [sq for t, sq in self.clear_ref if t < now - REF_EXCLUDE_S]
        if len(old) >= REF_MIN_SAMPLES:
            return float(np.percentile(old, 95)), "learned"
        return 1.0, "prior"

    def calibrate(self) -> dict:
        """Freeze the clear-sky reference from recent map-clear samples (call in clear weather)."""
        vals = [sq for _, sq in self.clear_ref] or list(self.recent_sq) or [1.0]
        self.manual = {"global": float(np.percentile(vals, 95)), "created_at": time.time(),
                       "samples": len(vals)}
        BASELINE_FILE.write_text(json.dumps(self.manual))
        return self.status()

    def status(self, now: float | None = None) -> dict:
        ref, src = self.reference(now or time.time())
        return {"mode": src, "created_at": self.manual["created_at"] if self.manual else None,
                "global": round(ref, 3), "clear_samples": len(self.clear_ref),
                "obstructed_skips": self.obstructed_skips, "samples": len(self.recent_sq)}

    # ---- per tick --------------------------------------------------------
    def update(self, t: float, sq: float | None, beam: tuple[float, float] | None,
               cell_idx: int | None, cell_env: float | None) -> dict | None:
        self.last_t = t
        if sq is None:
            return None
        sq = float(sq)
        self.recent_sq.append(sq)
        if beam is None or cell_idx is None:
            return None
        az, el = beam
        base = {"t": round(t, 2), "az": round(az, 2), "el": round(el, 2), "sq": round(sq, 3), "cell": cell_idx}
        if cell_env is None or cell_env < CLEAR_CELL:
            self.obstructed_skips += 1          # trees/roofline or unknown cell: not weather
            return base | {"fade": None, "norm_fade": None, "baseline": None, "src": "obstructed"}
        ref, src = self.reference(t)
        self.clear_ref.append((t, sq))
        if src == "prior":      # no clear-sky reference yet (~15 min after a start): never call ordinary signal "rain"
            return base | {"fade": None, "norm_fade": None, "baseline": None, "src": "learning"}
        fade = max(0.0, ref - sq)
        nf = fade * math.sin(math.radians(max(el, 1.0)))
        # clear-weather dips are sporadic (~15% of samples, measured); rain persists. Report the
        # rolling median over SMOOTH_S so single-slot dips do not paint storms.
        recent = [x["norm_fade_raw"] for x in self.samples if x["t"] > t - SMOOTH_S] + [nf]
        s = base | {"fade": round(fade, 3), "norm_fade_raw": round(nf, 3),
                    "norm_fade": round(float(np.median(recent)), 3), "baseline": round(ref, 3), "src": src}
        self.samples.append(s)
        return s

    def max_fade(self, window_s: float = 600) -> float:
        if not self.samples:
            return 0.0
        cutoff = self.samples[-1]["t"] - window_s
        return max((s["norm_fade"] for s in self.samples if s["t"] >= cutoff and s["norm_fade"] is not None),
                   default=0.0)

    @staticmethod
    def cell_fade(snr: np.ndarray, envelope: np.ndarray, el_deg: np.ndarray) -> np.ndarray:
        drop = np.where(snr >= 0, np.maximum(0.0, envelope - snr), 0.0)
        return drop * np.sin(np.radians(np.clip(el_deg, 1, 90)))
