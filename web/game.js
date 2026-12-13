// Guess the next satellite: before each 15-second switch, tap the satellite you think the dish will pick.
// 10 points for the exact one, 5 within 10°, 2 within 25°. The dish only shows its pick when it sweeps fresh
// sky, so some rounds end without a reveal (no points either way). Scores stay in this browser.
export function initGame(K) {
  const { S, $, esc, now, slotLeft, compass } = K;
  const KEY = "skydome.game";
  const G = { on: false, guess: null, guessName: "", state: "guess", boundary: 0, round: 0, score: 0, streak: 0, result: null, resultAt: 0, drawn: 0 };
  let best = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } })();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(best)); } catch { /* private mode */ } };
  const D = Math.PI / 180;
  function angle(az1, el1, az2, el2) {
    const c = Math.sin(el1 * D) * Math.sin(el2 * D) + Math.cos(el1 * D) * Math.cos(el2 * D) * Math.cos((az1 - az2) * D);
    return Math.acos(Math.min(1, Math.max(-1, c))) / D;
  }
  function start() {
    Object.assign(G, { on: true, guess: null, state: "guess", round: 0, score: 0, streak: 0, result: null });
    $("game").classList.remove("hidden");
    document.documentElement.classList.add("gaming");
    place(); render(true);
  }
  function stop() {
    G.on = false;
    $("game").classList.add("hidden");
    document.documentElement.classList.remove("gaming");
  }
  function place() {
    const hud = $("hud-left").getBoundingClientRect();
    $("game").style.top = innerWidth <= 700 ? `${hud.bottom + 8}px` : "";
  }
  // a tap on the dome while guessing; returns true when it counted as a guess
  function tap(id) {
    if (!G.on || G.state !== "guess" || id == null) return false;
    G.guess = id; G.guessName = S.sats.get(id)?.name || "";
    render(true);
    return true;
  }
  function frame() {
    if (!G.on) return;
    const t = now(), left = slotLeft(t);
    if (G.state === "guess" && G.guess != null && left < 1.2) { G.state = "wait"; G.boundary = t + left; G.round++; }
    else if (G.state === "wait") {
      const lock = S.frame?.lock;
      if (lock && lock.since >= G.boundary - 1.5) reveal(lock);
      else if (t > G.boundary + 10) { G.result = { kind: "hidden" }; G.state = "show"; G.resultAt = t; best.rounds = (best.rounds || 0) + 1; save(); }
    } else if (G.state === "show" && t - G.resultAt > 5) { G.state = "guess"; G.guess = null; G.result = null; S.pinned = null; $("tooltip").classList.add("hidden"); }
    render(false);
  }
  function reveal(lock) {
    const g = S.sats.get(G.guess);
    const hit = lock.norad_id === G.guess;
    const d = g ? angle(g.az, g.el, lock.az, lock.el) : 180;
    const pts = hit ? 10 : d < 10 ? 5 : d < 25 ? 2 : 0;
    G.score += pts; G.streak = pts ? G.streak + 1 : 0;
    best.rounds = (best.rounds || 0) + 1;
    if (hit) best.bullseyes = (best.bullseyes || 0) + 1;
    best.score = Math.max(best.score || 0, G.score);
    best.streak = Math.max(best.streak || 0, G.streak);
    save();
    G.result = { kind: hit ? "hit" : pts ? "close" : "miss", pts, d, name: lock.name, az: lock.az, el: lock.el };
    G.state = "show"; G.resultAt = now();
  }
  function render(force) {
    const ms = performance.now();
    if (!force && ms - G.drawn < 250) return;
    G.drawn = ms;
    const left = Math.ceil(slotLeft(now())), r = G.result;
    let msg;
    if (G.state === "guess") msg = G.guess != null
      ? `Your pick: <b>${esc(G.guessName)}</b>. Locks in at the switch in <b>${left} s</b>. Tap another to change.`
      : `Tap the satellite you think the dish will pick next. Switch in <b>${left} s</b>.`;
    else if (G.state === "wait") msg = "Switching… watching for the dish's pick.";
    else if (r.kind === "hidden") msg = "The dish kept its pick hidden this round (it only shows it when sweeping fresh sky). No score.";
    else if (r.kind === "hit") msg = `<b>Bullseye!</b> It picked ${esc(r.name)}. +10`;
    else msg = `It picked <b>${esc(r.name)}</b>, ${Math.round(r.d)}° from yours, ${Math.round(r.el)}° up in the ${compass(r.az)}. ${r.pts ? `Close: +${r.pts}` : "No points"}`;
    $("game").innerHTML = `<div class="gm-head"><b>Guess the next satellite</b><span>Round ${G.round + (G.state === "guess" ? 1 : 0)} · <b>${G.score}</b> pts${G.streak > 1 ? ` · streak ${G.streak}` : ""}</span><button id="gm-stop" class="round" aria-label="Stop the game">✕</button></div>
      <div class="gm-msg ${r ? `gm-${r.kind}` : ""}">${msg}</div>
      <div class="dim tiny">Hint: it likes satellites high up, away from red (blocked) sky and the orange TV belt. Best ${best.score || 0} pts · ${best.bullseyes || 0} bullseyes in ${best.rounds || 0} rounds.</div>`;
    $("gm-stop").onclick = stop;
  }
  addEventListener("resize", () => G.on && place());
  return { start, stop, tap, frame, get on() { return G.on; }, get guess() { return G.guess; } };
}
