// Find a satellite: search every Starlink by name or number, plus the space stations and Hubble.
// Over you right now: it gets picked on the dome. Elsewhere: the Earth view flies to it.
const STATIONS = [[25544, "ISS", "the International Space Station"], [48274, "Tiangong", "China's space station"], [20580, "Hubble", "the space telescope"]];

export function initFind({ S, $, esc, compass, GLOBE, OTHERS, PLANES, pinSat, pinPlane, setCam, closeOthers }) {
  const panel = $("find"), input = $("find-q"), list = $("find-list");
  let cat = null, loading = null, passes = null;

  async function catalog() {
    if (cat) return cat;
    loading ||= GLOBE.catalog().then((E) => {
      if (E) cat = E.ids.map((id, i) => ({ id, name: E.names[i], key: E.names[i].toLowerCase() }));
      return cat;
    });
    return loading;
  }
  async function stationPasses() {
    if (passes && Date.now() - passes.at < 15 * 60e3) return passes.list;
    try { passes = { at: Date.now(), list: (await (await fetch("/api/others", { cache: "no-store" })).json()).passes || [] }; } catch { passes = { at: Date.now(), list: [] }; }
    return passes.list;
  }
  const WORD = { N: "north", NE: "north-east", E: "east", SE: "south-east", S: "south", SW: "south-west", W: "west", NW: "north-west" };
  const clock = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = (t) => {
    const d = new Date(t * 1000), today = new Date();
    if (d.toDateString() === today.toDateString()) return "";
    return new Date(today.getTime() + 86400e3).toDateString() === d.toDateString() ? "tomorrow " : `${d.toLocaleDateString([], { weekday: "short" })} `;
  };

  function open() {
    closeOthers();
    panel.classList.remove("hidden"); $("find-btn").classList.add("on");
    input.value = ""; render();
    setTimeout(() => input.focus(), 30);
    catalog().then(render);
  }
  function close() { panel.classList.add("hidden"); $("find-btn").classList.remove("on"); input.blur(); }
  const toggle = () => (panel.classList.contains("hidden") ? open() : close());

  function overhead(id) {
    const s = S.sats.get(id);
    return s && !s.gone ? s : null;
  }
  function render() {
    const q = input.value.trim().toLowerCase().replace(/^starlink[- ]?/, "");
    const rows = [];
    const st = STATIONS.filter(([, n, what]) => !q || n.toLowerCase().includes(q) || what.includes(q));
    for (const [id, n, what] of st) {
      const o = OTHERS.get(id);
      rows.push(`<button class="fd-row" data-station="${id}"><span><b>${n}</b><span>${what}</span></span>${o ? `<em class="fd-now">over you</em>` : ""}</button>`);
    }
    const planes = [...(PLANES?.values() || [])];
    const ph = q ? planes.filter((o) => (o.call || "").toLowerCase().includes(q) || o.hex.includes(q) || (q.length >= 3 && "military".startsWith(q) && o.kind === "mil") || (q.length >= 3 && ("anonymous".startsWith(q) || "unidentified".startsWith(q)) && o.kind === "anon") || (q.length >= 3 && "helicopter".startsWith(q) && o.heli) || (o.reg || "").toLowerCase().startsWith(q))
      : planes.sort((a, b) => a.dist_km - b.dist_km).slice(0, 3);
    if (ph.length) rows.push(`<h4>${q ? "Airplanes" : "Airplanes nearest you"}</h4>`);
    for (const o of ph.slice(0, 12)) rows.push(`<button class="fd-row" data-plane="${esc(o.hex)}"><span><b>${o.heli ? "🚁" : "✈"} ${esc(o.call || o.reg || (o.kind === "anon" ? "Unidentified" : o.hex.toUpperCase()))}</b><span>${o.alt_ft.toLocaleString()} ft · ${Math.round(o.dist_km)} km ${compass(o.az)}${o.kind === "mil" ? " · military" : o.kind === "anon" ? " · anonymous" : ""}</span></span><em class="fd-now">dome</em></button>`);
    if (!q) {
      const now = [...S.sats.entries()].filter(([, s]) => !s.gone && s.name).sort((a, b) => b[1].el - a[1].el).slice(0, 8);
      if (now.length) rows.push(`<h4>Highest over you right now</h4>`);
      for (const [id, s] of now) rows.push(row(id, s.name));
    } else if (cat) {
      const hits = [];
      for (const c of cat) {
        const k = c.key.replace(/^starlink-/, "");
        if (k === q || k.startsWith(q) || (q.length >= 3 && c.key.includes(q)) || String(c.id) === q) hits.push(c);
        if (hits.length >= 40) break;
      }
      hits.sort((a, b) => (overhead(b.id) ? 1 : 0) - (overhead(a.id) ? 1 : 0) || a.key.length - b.key.length);
      if (!hits.length && !st.length && !ph.length) rows.push(`<p class="dim">No Starlink called that. Try the number after "STARLINK-", like 3512.</p>`);
      for (const c of hits.slice(0, 25)) rows.push(row(c.id, c.name));
    } else {
      rows.push(`<p class="dim">Loading every Starlink…</p>`);
    }
    list.innerHTML = rows.join("");
  }
  function row(id, name) {
    const s = overhead(id);
    const where = s ? `over you now · ${Math.round(s.el)}° up, ${compass(s.az)}` : "somewhere else on Earth";
    return `<button class="fd-row" data-sat="${id}"><span><b>${esc(name)}</b><span>${where}</span></span>${s ? `<em class="fd-now">dome</em>` : `<em>Earth ›</em>`}</button>`;
  }
  async function pickStation(id, btn) {
    const o = OTHERS.get(id), sub = btn.querySelector("span > span");
    if (o) { sub.textContent = `Over you now: ${Math.round(o.el)}° up, toward the ${compass(o.az)}. Look for its label on the dome.`; return; }
    sub.textContent = "Checking its next pass…";
    const p = (await stationPasses()).filter((x) => x.norad_id === id && x.end > Date.now() / 1000).sort((a, b) => a.start - b.start);
    const eye = p.find((x) => x.eye);
    sub.textContent = eye ? `Next one you can see: ${day(eye.start)}${clock(eye.start)} from the ${WORD[eye.from] || eye.from}, up to ${Math.round(eye.max_el)}°.`
      : p[0] ? `Next pass ${day(p[0].start)}${clock(p[0].start)}, but in daylight or Earth's shadow, so not by eye.`
        : "Not over you in the next two days.";
  }
  list.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.station) { pickStation(+b.dataset.station, b); return; }
    if (b.dataset.plane) { close(); if (GLOBE.on) setCam("orbit"); pinPlane(b.dataset.plane); return; }
    const id = +b.dataset.sat;
    close();
    if (overhead(id)) { if (GLOBE.on) setCam("orbit"); pinSat(id); } else { setCam("earth"); GLOBE.focus(id); }
  });
  input.addEventListener("input", render);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
    if (e.key === "Enter") list.querySelector("button[data-sat]")?.click();
  });
  $("find-close").addEventListener("click", close);
  $("find-btn").addEventListener("click", toggle);
  return { open, close, toggle, get on() { return !panel.classList.contains("hidden"); } };
}
