// The Learn tab: the fleet right now, space weather, the satellites coming down, short lessons with a
// "show me" each, and the guessing game. Everything here comes from the Mac (/api/fleet, /api/spaceweather),
// which fetched the public sources itself.
const STAGE = [["working", "Working", "#9fbcd6"], ["climbing", "New, climbing", "#5cff9d"], ["retiring", "Being lowered", "#ffb547"],
  ["coming_down", "Coming down", "#ff4d6a"], ["off_shell", "Between shells", "#7d8796"]];

export const LESSONS = [
  { title: "Why your dish switches every 15 seconds", act: ["slot"], show: "Show me on the dome",
    text: "The network re-plans every 15 seconds, at :12, :27, :42 and :57 past each minute. Each time, your dish can be handed to a different satellite as the one it's using slides toward the horizon. Your dish steers its beam electronically, so the switch takes a split second." },
  { title: "Why it never points at the TV satellites", act: ["geo"], show: "Show me the TV belt",
    text: "TV and weather satellites hang over the equator, 35,786 km up, and stay in one spot in your sky. Starlink must not drown out their signals, so dishes keep their beams well away from that arc. In the northern half of the world, that's why your dish mostly looks north." },
  { title: "What a shell is", act: ["earth", "shell"], show: "Show me the shells",
    text: "A shell is a crowd of satellites flying at the same height and tilt. The tilt (inclination) sets how far north and south they reach: a 53° shell swings between 53° north and 53° south, so it covers the busy middle of the world, and the 97° shell crosses near both poles. Within a shell, satellites follow each other around rings called planes." },
  { title: "Why new satellites look like a train", act: ["launch", "newest"], show: "Show me the newest launch",
    text: "A rocket drops off a whole stack at once, so they start out in a line on one orbit. Over the next weeks each one climbs and drifts to its own slot. Right after launch, low and catching sunlight, they look like a string of moving stars." },
  { title: "Why satellites fall", act: ["earth", "stage:coming_down"], show: "Show me the ones coming down",
    text: "Even hundreds of km up there's a trace of air. It drags on every satellite and slowly lowers it, so working ones nudge themselves back up with small electric thrusters. At the end of their working life (about five years) they're steered down on purpose and burn up completely in the atmosphere." },
  { title: "How fast is 7.6 km a second?", act: ["speed", 600], show: "Show me at 600× speed",
    text: "About 27,000 km/h: fast enough to cross the United States in about 10 minutes and to circle the Earth in about an hour and a half. A Starlink sees around 15 sunrises a day." },
  { title: "Why you can only see them around dusk and dawn", act: ["tab", "tonight"], show: "See tonight's passes",
    text: "Satellites don't glow: they shine by reflecting sunlight. You need a dark sky where you are while the satellite, hundreds of km up, is still in sunshine. That happens for an hour or two after sunset and before sunrise." },
  { title: "How rain gets in the way", act: ["view", "storm"], show: "Show me the Weather view",
    text: "Starlink talks to your dish with Ku-band radio, around 11 to 14 GHz. Heavy rain soaks up and scatters those waves, so the signal fades when a downpour crosses the beam's path. The Weather view lines up the live radar with your beam." },
];

export function learnHTML(fleet, sw, H) {
  const { esc, when, num } = H;
  const P = [];
  P.push(`<div class="game-card"><div><b>Guess the next satellite</b><br><span>Before each 15-second switch, tap the one you think your dish will pick.</span></div><button class="ex-cta" data-act="game">Play</button></div>`);
  if (fleet && !fleet.pending) {
    const c = fleet.counts, tot = c.in_orbit || 1;
    P.push(`<h4>The fleet right now</h4>
      <div class="stats"><div><b>${num(c.in_orbit)}</b><span>in orbit</span></div><div><b>${num(c.launched_ever)}</b><span>launched since 2019</span></div>
      <div><b>${num(c.came_down_ever)}</b><span>came back down (${num(c.came_down_30d)} in 30 days)</span></div></div>
      <div class="stagebar">${STAGE.map(([k, , col]) => `<i style="width:${(100 * (c[k] || 0) / tot).toFixed(2)}%;background:${col}"></i>`).join("")}</div>
      <div class="keyrow">${STAGE.map(([k, label, col]) => `<span><i style="background:${col}"></i>${label} ${num(c[k] || 0)}</span>`).join("")}</div>
      <button class="ex-cta" data-act="earth" data-arg="stage">See them all on Earth</button>`);
  }
  P.push(swHTML(sw, H));
  if (fleet && !fleet.pending) {
    const w = fleet.watch.filter((x) => x.stage === "coming_down").slice(0, 8);
    if (w.length) {
      P.push(`<h4>Coming down</h4><p class="dim tiny">The lowest, fastest-sinking Starlinks right now. Old ones are steered down on purpose and burn up completely. Times are rough guesses from how fast each is sinking${fleet.counts.trend_days ? "" : " (from air drag until the Mac's daily height log fills in)"}.</p>` +
        w.map((x) => `<button class="row-btn" data-act="focus" data-arg="${x.norad_id}"><span><b>${esc(x.name)}</b> · ${x.alt_km} km up, sinking ${Math.abs(x.rate_km_day).toFixed(1)} km a day${x.days_left != null ? ` · back ${soon(x.days_left)}` : ""}${x.next_pass ? `<br>Over you ${when(x.next_pass.start)}, up to ${Math.round(x.next_pass.max_el)}°${x.next_pass.eye ? " · you could see it" : ""}` : ""}</span><span>Earth ›</span></button>`).join(""));
    }
    if (fleet.came_down?.length) P.push(`<h4>Came down lately</h4><p class="dim tiny">${fleet.came_down.slice(0, 8).map((x) => `${esc(x.name)} (${fmtDay(x.date)}${x.launched ? `, launched ${x.launched.slice(0, 4)}` : ""})`).join(" · ")}</p>`);
  }
  P.push(`<h4>Lessons</h4>` + LESSONS.map((l, i) => `<details class="lesson"><summary>${esc(l.title)}</summary><p>${l.text}</p><button class="ex-cta" data-lesson="${i}">${esc(l.show)}</button></details>`).join(""));
  P.push(`<p class="dim tiny">Orbits and the satellite catalogue: CelesTrak. Space weather: NOAA Space Weather Prediction Center. Launch times: The Space Devs (Launch Library 2). The Mac fetches these; your location never leaves it.</p>`);
  return P.join("");
}

function swHTML(sw, H) {
  if (!sw) return `<h4>Space weather</h4><p class="dim">Space weather comes from your own server's live feed${window.__skyDemo ? ", so the demo doesn't have it" : "; it isn't in yet"}.</p>`;
  if (sw.pending) return `<h4>Space weather</h4><p class="dim">Fetching the latest from NOAA…</p>`;
  const kp = sw.kp_now ?? 0, col = (k) => (k >= 7 ? "#ff4d6a" : k >= 5 ? "#ffb547" : "#3ee6ff");
  const week = sw.kp_week || [], n = week.length;
  const bars = week.map(([, k], i) => `<rect x="${(i / n * 240).toFixed(1)}" y="${(44 - k / 9 * 44).toFixed(1)}" width="${(240 / n - 0.8).toFixed(1)}" height="${(k / 9 * 44).toFixed(1)}" fill="${col(k)}" opacity="0.85"/>`).join("");
  const days = (sw.forecast || []).map((f) => `${new Date(`${f.date}T12:00:00Z`).toLocaleDateString([], { weekday: "short" })} Kp ${f.kp_max.toFixed(1)}${f.g ? ` (G${f.g} storm)` : ""}`).join(" · ");
  const stormy = (sw.forecast || []).some((f) => f.g > 0) || (sw.g_now || 0) > 0;
  return `<h4>Space weather</h4>
    <div class="kp"><div class="kp-now"><b style="color:${col(kp)}">${kp.toFixed(1)}</b><span>Kp now<br>${H.esc(sw.level || "")}</span></div>
      <svg viewBox="0 0 240 44" preserveAspectRatio="none" aria-label="Kp over the last week"><line x1="0" x2="240" y1="${44 - 5 / 9 * 44}" y2="${44 - 5 / 9 * 44}" stroke="#ffb547" stroke-dasharray="3 3" stroke-width="0.6" opacity="0.6"/>${bars}</svg></div>
    <p class="dim tiny">The last week, every 3 hours; the dashed line is storm level (Kp 5). Next days: ${days || "no forecast"}.${stormy ? " <b>A geomagnetic storm is expected.</b>" : ""}</p>
    <p>Kp measures how hard the Sun's wind is shaking Earth's magnetic field, from 0 (calm) to 9. In a storm the upper atmosphere heats up and swells, and low satellites feel much more drag. In February 2022 a fairly minor storm caught 49 freshly launched Starlinks in a very low orbit, and about 40 of them fell back and burned up. Since then new ones are dropped off higher. Big storms also push the northern lights much farther south than usual.</p>
    <p class="dim tiny">The Sun's radio brightness (F10.7) is ${sw.f107 ?? "?"}${sw.f107_90d ? `, against a 3-month average of ${sw.f107_90d}` : ""}: higher means a warmer, puffier upper atmosphere and more drag. Updated ${H.when(sw.fetched_at)}.</p>`;
}

function soon(d) { return d < 2 ? "in a day or two" : d < 7 ? "within a week" : d < 30 ? `in about ${Math.round(d / 7)} weeks` : d < 365 ? `in about ${Math.round(d / 30.4)} months` : "in over a year"; }
function fmtDay(d) { return new Date(`${d}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric" }); }
