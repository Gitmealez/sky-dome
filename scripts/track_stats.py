#!/usr/bin/env python3
"""Beam-track statistics from the history DB over a time window: clear cells/min, lock coverage, handoffs."""
import sqlite3, sys, time
t1 = float(sys.argv[2]) if len(sys.argv) > 2 else time.time()
t0 = t1 - float(sys.argv[1]) * 60 if len(sys.argv) > 1 else t1 - 1800
db = sqlite3.connect("file:data/history.db?mode=ro", uri=True)
q = lambda sql: db.execute(sql, (t0, t1)).fetchone()[0]
mins = (t1 - t0) / 60
ticks = q("SELECT COUNT(*) FROM ticks WHERE t>=? AND t<?")
locked = q("SELECT COUNT(*) FROM ticks WHERE t>=? AND t<? AND lock_id IS NOT NULL")
err = q("SELECT AVG(lock_err) FROM ticks WHERE t>=? AND t<? AND lock_id IS NOT NULL")
sats = q("SELECT COUNT(DISTINCT lock_id) FROM ticks WHERE t>=? AND t<? AND lock_id IS NOT NULL")
clear = q("SELECT COUNT(*) FROM events WHERE t>=? AND t<? AND snr>=0.5")
allev = q("SELECT COUNT(*) FROM events WHERE t>=? AND t<?")
hand = q("SELECT COUNT(*) FROM handoffs WHERE t>=? AND t<? AND to_id IS NOT NULL")
up = max(ticks / 60.0, 1e-6)   # server uptime in the window (1 tick/s)
print(f"window {mins:.1f} min ({up:.1f} min uptime): {clear / up:.1f} clear cells/min ({allev} cells total), "
      f"lock in {locked}/{ticks} ticks ({100 * locked / max(ticks, 1):.1f}%), {sats} distinct sats, "
      f"mean lock err {err if err is None else round(err, 2)} deg, {hand} handoffs")
