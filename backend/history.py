"""SQLite ring buffer so the 4D timeline survives reloads: ticks and handoffs for a week (the fingerprint),
raw map writes for a day (they are the bulky part)."""
from __future__ import annotations

import sqlite3
import threading
import time

from .config import DATA

DB_FILE = DATA / "history.db"
KEEP_S = 7 * 86400
KEEP_EVENTS_S = 86400

SCHEMA = """
CREATE TABLE IF NOT EXISTS ticks (t REAL PRIMARY KEY, sq REAL, beam_az REAL, beam_el REAL,
                                  fade REAL, norm_fade REAL, lock_id INTEGER, lock_err REAL);
CREATE TABLE IF NOT EXISTS events (t REAL, idx INTEGER, snr REAL, az REAL, el REAL);
CREATE INDEX IF NOT EXISTS events_t ON events(t);
CREATE TABLE IF NOT EXISTS handoffs (t REAL PRIMARY KEY, from_id INTEGER, from_name TEXT,
                                     duration_s REAL, err_deg REAL, to_id INTEGER, to_name TEXT);
"""


class History:
    def __init__(self, path=DB_FILE):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.executescript(SCHEMA)
        cols = [r[1] for r in self.db.execute("PRAGMA table_info(handoffs)")]
        for col, typ in (("to_id", "INTEGER"), ("to_name", "TEXT")):
            if col not in cols:
                self.db.execute(f"ALTER TABLE handoffs ADD COLUMN {col} {typ}")
        self.lock = threading.Lock()
        self.last_prune = 0.0

    def add_tick(self, t, sq, beam, sample, lock):
        with self.lock:
            self.db.execute("INSERT OR REPLACE INTO ticks VALUES (?,?,?,?,?,?,?,?)", (
                round(t, 2), sq, beam[0] if beam else None, beam[1] if beam else None,
                sample["fade"] if sample else None, sample["norm_fade"] if sample else None,
                lock["norad_id"] if lock else None, lock["err_deg"] if lock else None))

    def add_events(self, rows):
        if rows:
            with self.lock:
                self.db.executemany("INSERT INTO events VALUES (?,?,?,?,?)", rows)

    def add_handoff(self, h):
        with self.lock:
            self.db.execute("INSERT OR REPLACE INTO handoffs VALUES (?,?,?,?,?,?,?)",
                            (h["t"], h["from_id"], h["from_name"], h["duration_s"], h["err_deg"],
                             h.get("to_id"), h.get("to_name")))

    def commit_and_prune(self):
        now = time.time()
        with self.lock:
            if now - self.last_prune > 300:
                for table, keep in (("ticks", KEEP_S), ("events", KEEP_EVENTS_S), ("handoffs", KEEP_S)):
                    self.db.execute(f"DELETE FROM {table} WHERE t < ?", (now - keep,))
                self.last_prune = now
            self.db.commit()

    def query(self, minutes: float, max_ticks: int = 2400) -> dict:
        cut = time.time() - minutes * 60
        with self.lock:
            ticks = self.db.execute("SELECT * FROM ticks WHERE t >= ? ORDER BY t", (cut,)).fetchall()
            events = self.db.execute("SELECT * FROM events WHERE t >= ? ORDER BY t", (cut,)).fetchall()
            hand = self.db.execute("SELECT * FROM handoffs WHERE t >= ? ORDER BY t", (cut,)).fetchall()
        if len(ticks) > max_ticks:   # keep the max-fade tick of each bucket so storms survive downsampling
            step = len(ticks) / max_ticks
            out = []
            for b in range(max_ticks):
                chunk = ticks[int(b * step):int((b + 1) * step)] or ticks[int(b * step):int(b * step) + 1]
                out.append(max(chunk, key=lambda r: r[5] or 0))
            ticks = out
        return {"from": cut, "to": time.time(),
                "ticks": [list(r) for r in ticks],
                "tick_fields": ["t", "sq", "beam_az", "beam_el", "fade", "norm_fade", "lock_id", "lock_err"],
                "events": [list(r) for r in events],
                "event_fields": ["t", "idx", "snr", "az", "el"],
                "handoffs": [list(r) for r in hand],
                "handoff_fields": ["t", "from_id", "from_name", "duration_s", "err_deg", "to_id", "to_name"]}
