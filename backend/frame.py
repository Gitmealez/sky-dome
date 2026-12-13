"""Obstruction-map geometry: (row, col) cell -> dish frame -> NED -> ENU / az-el.

The map is a polar plot around the dish boresight (FRAME_UT) or the zenith (FRAME_EARTH).
Unknowns we calibrate empirically: in-plane rotation (k * 90 deg), mirror, radial law, and
whether the status quaternion maps dish->NED (q) or NED->dish (q*).
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from itertools import product

import numpy as np

from .config import DATA

CALIB_FILE = DATA / "frame_calibration.json"

# FRAME_EARTH: dish z -> up, x -> north, y -> west (right-handed in NED)
_R_EARTH = np.array([[1.0, 0.0, 0.0],
                     [0.0, -1.0, 0.0],
                     [0.0, 0.0, -1.0]])


@dataclass
class FrameTransform:
    rot: int = 0                # in-plane rotation, multiples of 90 deg (CCW in (col,row) space)
    flip: bool = False          # mirror the column axis before rotating
    radial: str = "linear"      # "linear": theta = r*thetaMax ; "sin": sin(theta) = r*sin(thetaMax)
    quat: str = "q"             # "q": R(q) is dish->NED ; "qc": conjugate
    time_offset_s: float = 0.0  # map-update latency applied when matching to ephemeris
    extra_deg: float = 0.0      # extra in-plane rotation (only used for null tests)
    meta: dict = field(default_factory=dict)

    @property
    def key(self) -> str:
        extra = f"{self.extra_deg:+g}" if self.extra_deg else ""
        return f"rot{self.rot * 90}{extra}{'-flip' if self.flip else ''}-{self.radial}-{self.quat}"


def candidates(radials=("linear", "sin"), quats=("q",)) -> list[FrameTransform]:
    return [FrameTransform(rot=r, flip=f, radial=rl, quat=q)
            for r, f, rl, q in product(range(4), (False, True), radials, quats)]


def quat_matrix(q: dict, which: str = "q") -> np.ndarray:
    w, x, y, z = q["qScalar"], q["qX"], q["qY"], q["qZ"]
    m = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
                  [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
                  [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]])
    return m if which == "q" else m.T


def cell_uv(n: int) -> tuple[np.ndarray, np.ndarray]:
    """Normalized plane coords per cell: u along columns, v along rows, radius 1 at the map edge."""
    c, half = (n - 1) / 2.0, n / 2.0
    rows, cols = np.mgrid[0:n, 0:n]
    return (cols - c) / half, (rows - c) / half


def dish_vectors(tf: FrameTransform, n: int, max_theta_deg: float,
                 rows: np.ndarray | None = None, cols: np.ndarray | None = None) -> np.ndarray:
    """Unit vectors in the dish (or earth-up) frame for every cell, or for given rows/cols."""
    c, half = (n - 1) / 2.0, n / 2.0
    if rows is None:
        u, v = cell_uv(n)
    else:
        u, v = (np.asarray(cols) - c) / half, (np.asarray(rows) - c) / half
    if tf.flip:
        u = -u
    ang = np.radians((tf.rot % 4) * 90.0 + tf.extra_deg)
    cs, sn = np.cos(ang), np.sin(ang)
    u, v = u * cs - v * sn, u * sn + v * cs
    r = np.hypot(u, v)
    tmax = np.radians(max_theta_deg)
    if tf.radial == "sin":
        theta = np.arcsin(np.clip(r * np.sin(tmax), 0, 1))
    else:
        theta = r * tmax
    with np.errstate(invalid="ignore", divide="ignore"):
        du = np.where(r > 0, u / r, 0.0)
        dv = np.where(r > 0, v / r, 0.0)
    st = np.sin(theta)
    return np.stack([st * du, st * dv, np.cos(theta)], axis=-1)


def to_enu(dish_vec: np.ndarray, tf: FrameTransform, frame: str, q: dict | None) -> np.ndarray:
    rmat = _R_EARTH if frame == "FRAME_EARTH" or q is None else quat_matrix(q, tf.quat)
    ned = dish_vec @ rmat.T
    return np.stack([ned[..., 1], ned[..., 0], -ned[..., 2]], axis=-1)


def boresight_azel(q: dict, which: str = "q") -> tuple[float, float]:
    ned = quat_matrix(q, which) @ np.array([0.0, 0.0, 1.0])
    return (float(np.degrees(np.arctan2(ned[1], ned[0])) % 360),
            float(np.degrees(np.arcsin(-ned[2]))))


def load_calibration() -> FrameTransform | None:
    if not CALIB_FILE.exists():
        return None
    d = json.loads(CALIB_FILE.read_text())
    return FrameTransform(rot=d["rot"], flip=d["flip"], radial=d["radial"], quat=d["quat"],
                          time_offset_s=d.get("time_offset_s", 0.0), extra_deg=d.get("extra_deg", 0.0),
                          meta=d.get("meta", {}))


def save_calibration(tf: FrameTransform) -> None:
    d = asdict(tf)
    d["key"] = tf.key
    CALIB_FILE.write_text(json.dumps(d, indent=2))


class SkyGrid:
    """Caches per-cell dish vectors for one transform; maps to ENU/az-el per attitude."""

    def __init__(self, tf: FrameTransform, n: int = 123, max_theta_deg: float = 80.0):
        self.tf, self.n, self.max_theta = tf, n, max_theta_deg
        self.dish = dish_vectors(tf, n, max_theta_deg).reshape(-1, 3)

    def enu(self, frame: str, q: dict | None) -> np.ndarray:
        return to_enu(self.dish, self.tf, frame, q)

    def azel(self, frame: str, q: dict | None) -> tuple[np.ndarray, np.ndarray]:
        e = self.enu(frame, q)
        return (np.degrees(np.arctan2(e[:, 0], e[:, 1])) % 360,
                np.degrees(np.arcsin(np.clip(e[:, 2], -1, 1))))
