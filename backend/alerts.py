"""Alert rules: decide when something is worth a push, remember what was sent (across restarts),
and keep a short log the page shows as the in-app alert list.

Rules (each can be switched off on the page):
  offline  the Mac can't reach the dish for 5 min (not in the first 10 min after a server start),
           and once more when it is back. A restart while it's down does not page again.
  train    a fresh launch train (launched in the last ~3 weeks) will cross your dark sky, rising to
           25°+, starting in the next 20 min. "May be visible": fresh orbits can be minutes off.
  bright   the ISS, Tiangong or Hubble will cross your dark sky, sunlit (so you can see it with the eye),
           rising to 20°+, starting in the next 10 min.
  skyline  blocked sky grew 3+ points in a week, over cells mapped on both days (new growth on a tree,
           a new roof line). Daytime only.
  overhead off by default: an aircraft circles above you (1.5 turns within 5 km), or a helicopter stays there
           6 minutes. Once per aircraft every 3 hours. With the online feed this keeps it asking all day.
  rain     BETA, off by default: signal fade >= 10% held for 10 min with a learned clear-sky baseline.
           Unverified in real rain, so it stays off until it has been checked against radar.
At most 8 pushes a day across all rules ("test" is exempt).
"""
from __future__ import annotations

import json
import os
import time
from datetime import datetime

from .config import DATA

STATE_FILE = DATA / "alerts_state.json"
LOG_FILE = DATA / "alerts_log.jsonl"
DEFAULT_PREFS = {"offline": True, "train": True, "bright": True, "skyline": True, "overhead": False, "rain": False}
DAILY_CAP = 8
OFFLINE_AFTER_S = 300
BACK_AFTER_S = 120
STARTUP_GRACE_S = 600
TRAIN_LEAD_S = 20 * 60
TRAIN_MIN_EL = 25.0
BRIGHT_LEAD_S = 10 * 60
BRIGHT_MIN_EL = 20.0
PLAIN = {"ISS": "The space station", "Tiangong": "China's space station", "Hubble": "Hubble"}
OVERHEAD_AGAIN_S = 3 * 3600
RAIN_FADE = 0.10
RAIN_HOLD_S = 600
RAIN_COOLDOWN_S = 3 * 3600


def _hm(t: float) -> str:
    return datetime.fromtimestamp(t).strftime("%-I:%M %p")


class Alerts:
    def __init__(self, push):
        self.push = push
        self.state = {"prefs": dict(DEFAULT_PREFS), "sent": {}, "offline_notified": False, "last": {}}
        if STATE_FILE.exists():
            try:
                self.state |= json.loads(STATE_FILE.read_text())
            except Exception:
                pass
        self.state["prefs"] = {k: bool(self.state.get("prefs", {}).get(k, v)) for k, v in DEFAULT_PREFS.items()}
        self.started = time.time()
        self.last_check = self.started
        self.back_since: float | None = None
        self.rain_since: float | None = None

    # ---- persistence ---------------------------------------------------------------------
    def _save(self) -> None:
        cut = time.time() - 3 * 86400
        self.state["sent"] = {k: v for k, v in self.state["sent"].items() if v >= cut}
        tmp = STATE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.state, indent=1))
        tmp.replace(STATE_FILE)

    def prefs(self) -> dict:
        return dict(self.state["prefs"])

    def set_prefs(self, p: dict) -> dict:
        for k in DEFAULT_PREFS:
            if k in p:
                self.state["prefs"][k] = bool(p[k])
        self._save()
        return self.prefs()

    def log(self, n: int = 30) -> list[dict]:
        if not LOG_FILE.exists():
            return []
        rows = [json.loads(x) for x in LOG_FILE.read_text().splitlines()[-n:] if x.strip()]
        return rows[::-1]

    def _sent_today(self) -> int:
        cut = time.time() - 86400
        return sum(1 for r in self.log(60) if r["t"] >= cut and r["kind"] != "test" and r.get("pushed"))

    # ---- delivery ------------------------------------------------------------------------
    def fire(self, kind: str, key: str, title: str, body: str, expires: float | None = None) -> dict | None:
        """Send once per `key`. Logged even when push isn't set up, so the in-app list still works."""
        if key in self.state["sent"]:
            return None
        if kind != "test" and self._sent_today() >= DAILY_CAP:
            return None
        res = self.push.send(kind, title, body, collapse=key, expires=expires) if self.push.ready and self.push.devices else \
            {"sent": 0, "failed": 0, "errors": ["push not set up" if not self.push.ready else "no phone registered"]}
        self.state["sent"][key] = time.time()
        self._save()
        row = {"t": round(time.time()), "kind": kind, "title": title, "body": body,
               "pushed": res["sent"] > 0, "result": res}
        with LOG_FILE.open("a") as f:
            f.write(json.dumps(row) + "\n")
        _trim(LOG_FILE, 300)
        return row

    def check_overhead(self, circling: list[dict]) -> list[dict]:
        """Called every few seconds with the aircraft going round above you (backend.planes)."""
        if not self.state["prefs"]["overhead"]:
            return []
        now, last, fired = time.time(), self.state.setdefault("overhead", {}), []
        for a in circling:
            if now - last.get(a["hex"], 0) < OVERHEAD_AGAIN_S:
                continue
            last[a["hex"]] = now
            for k in [k for k, v in last.items() if now - v > OVERHEAD_AGAIN_S]:
                del last[k]
            what = "Helicopter" if a["heli"] else "Military aircraft" if a["kind"] == "mil" else "Aircraft"
            name = a["call"] or a["reg"] or "no name sent"
            who = f" ({a['owner']})" if a.get("owner") else ""
            fired.append(self.fire("overhead", f"overhead-{a['hex']}-{int(now // 60)}", f"{what} circling above you",
                                   f"{name}{who}, {a['alt_ft']:,} ft up, {a['ground_km']} km away."))
        return [f for f in fired if f]

    # ---- rules ---------------------------------------------------------------------------
    def check(self, *, last_ok: float, tonight: dict | None, growth: dict | None, storm: dict | None,
              stations: list[dict] | None = None) -> list[dict]:
        """Called about once a minute from the server (in a thread: pushes block)."""
        now = time.time()
        if now - self.last_check > 300:          # the Mac slept or the loop stalled: treat it as a fresh start
            self.started = now
        self.last_check = now
        p = self.state["prefs"]
        fired = []

        # offline / back
        down_for = now - last_ok if last_ok else now - self.started
        if down_for >= OFFLINE_AFTER_S and now - self.started >= STARTUP_GRACE_S:
            self.back_since = None
            if not self.state["offline_notified"]:
                self.state["offline_notified"] = True
                self._save()
                if p["offline"]:
                    fired.append(self.fire("offline", f"offline-{int(now // 60)}", "Dish stopped answering",
                                           f"The Mac hasn't heard from your dish since {_hm(last_ok) if last_ok else 'the server started'}. "
                                           "Power or the Ethernet cable are the usual suspects."))
        elif self.state["offline_notified"] and down_for < 10:
            self.back_since = self.back_since or now
            if now - self.back_since >= BACK_AFTER_S:
                self.state["offline_notified"] = False
                self._save()
                if p["offline"]:
                    fired.append(self.fire("offline", f"back-{int(now // 60)}", "Dish is back", "Your dish is answering again."))

        # fresh launch train starting soon
        if p["train"] and tonight:
            trains = self.state.setdefault("trains", [])          # [launch, start] already announced
            for e in tonight.get("events", []):
                if not (e["kind"] == "train" and e.get("fresh") and e["max_el"] >= TRAIN_MIN_EL and 0 < e["start"] - now <= TRAIN_LEAD_S):
                    continue
                if any(l == e["launch"] and abs(s - e["start"]) < 2700 for l, s in trains):
                    continue                                       # same pass, recomputed with a slightly different time
                trains.append([e["launch"], e["start"]])
                del trains[:-50]
                mins = max(1, round((e["start"] - now) / 60))
                fired.append(self.fire("train", f"train-{e['launch']}-{int(e['start'])}", f"Satellite train in {mins} min",
                                       f"About {e['count']} new Starlinks in a line, from the {e['from']} around {_hm(e['start'])}, "
                                       f"rising to {round(e['max_el'])}°. May be visible to the eye; times can be a few minutes off.",
                                       expires=e["end"]))

        # a station or Hubble you can see with the eye, starting soon
        if p["bright"] and stations:
            seen = self.state.setdefault("brights", [])           # [norad_id, start] already announced
            for e in stations:
                if not (e.get("eye") and e["max_el"] >= BRIGHT_MIN_EL and 0 < e["start"] - now <= BRIGHT_LEAD_S):
                    continue
                if any(n == e["norad_id"] and abs(s - e["start"]) < 1200 for n, s in seen):
                    continue                                       # same pass, predicted again a few seconds off
                seen.append([e["norad_id"], e["start"]])
                del seen[:-50]
                mins = max(1, round((e["start"] - now) / 60))
                who = PLAIN.get(e["name"], e["name"])
                fired.append(self.fire("bright", f"bright-{e['norad_id']}-{int(e['start'])}", f"{e['name']} overhead in {mins} min",
                                       f"{who} rises in the {_dir(e['from'])} around {_hm(e['start'])}, up to {round(e['max_el'])}°, "
                                       f"and sets in the {_dir(e['to'])}. A steady light, no blinking.", expires=e["end"]))

        # blocked sky growing week over week (daytime only)
        hour = datetime.now().hour
        if p["skyline"] and growth and growth["growth"] >= 3 and 9 <= hour < 21:
            worst = growth.get("worst")
            fired.append(self.fire("skyline", f"skyline-{datetime.now():%G-W%V}", "More of your sky is blocked",
                                   f"Blocked sky went from {growth['from_pct']:.0f}% to {growth['to_pct']:.0f}% since {growth['since']}"
                                   + (f", mostly toward the {worst}" if worst else "") + ". New growth on a tree?"))

        # rain (beta)
        if storm and storm.get("baseline_mode") == "learned" and (storm.get("max_fade") or 0) >= RAIN_FADE:
            self.rain_since = self.rain_since or now
        else:
            self.rain_since = None
        if p["rain"] and self.rain_since and now - self.rain_since >= RAIN_HOLD_S:
            if now - self.state["last"].get("rain", 0) >= RAIN_COOLDOWN_S:
                self.state["last"]["rain"] = now
                fired.append(self.fire("rain", f"rain-{int(now // 600)}", "Rain fade over your dish (beta)",
                                       f"Signal has been {round(storm['max_fade'] * 100)}% below clear sky for 10 minutes."))
        return [f for f in fired if f]


def _dir(c: str) -> str:
    return {"N": "north", "NE": "north-east", "E": "east", "SE": "south-east", "S": "south",
            "SW": "south-west", "W": "west", "NW": "north-west"}.get(c, c)


def _trim(path, keep: int) -> None:
    try:
        lines = path.read_text().splitlines()
        if len(lines) > keep * 2:
            tmp = path.with_suffix(".tmp")
            tmp.write_text("\n".join(lines[-keep:]) + "\n")
            os.replace(tmp, path)
    except Exception:
        pass
