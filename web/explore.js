// Explore: everything beyond the live dome, behind one button.
//   Tonight       passes you might see with your eyes (sunlit satellites over a dark sky)
//   Trees & roof  the skyline your dish has mapped, as a panorama and as walls on the dome
//   Dish's day    replay of where the beam went, the numbers behind it, and a poster to save
//   Alerts        what the Mac pushes to your iPhone, and the log of what it sent
//   Sky Finder    (iPhone app only) the overlay on the camera, steered by the phone's motion sensors
// Nothing here sends your location anywhere: the phone's position stays inside this page.

import { PLACES, bearingKm, labelPriority } from "./places.js";
import { learnHTML, LESSONS } from "./learn.js";

export function initExplore(K) {
  const { THREE, S, G, scene, camera, controls, renderer, R, azel, fatLine, makeLabel, setLabel,
    pointsLayer, wBegin, wPush, wEnd, $, esc, compass, FAT, LABELS, DISH_TOP, BEAM_FROM, setView, scaleLabel, declutter, act,
    PLANES, PLANE_FILTERS, setPlaneFilter, planeName, planeIcon, planeLook, pinPlane, planesWait, NO_PLANES, setCam } = K;
  const native = window.webkit?.messageHandlers?.skydome || null;
  const X = { open: false, tab: "all", data: {}, sel: null, replay: null, ar: null, wall: true, loadedAt: {} };
  const overlay = new THREE.Group(); scene.add(overlay);      // per-tab drawings on the dome
  const heat = pointsLayer(20000, 2.6, 0.9); heat.visible = false; scene.add(heat);
  const arGroup = new THREE.Group(); arGroup.visible = false; scene.add(arGroup);
  const C = new THREE.Color(), C2 = new THREE.Color();
  const api = (p, opt) => fetch(p, opt).then((r) => (r.ok || r.status === 202 ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))));
  const clock = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = (t) => new Date(t * 1000).toLocaleDateString([], { weekday: "short" });
  const when = (t) => { const d = new Date(t * 1000), n = new Date(); return d.toDateString() === n.toDateString() ? clock(t) : `${day(t)} ${clock(t)}`; };
  const pct = (x) => `${Math.round(x)}%`;
  const deg = Math.PI / 180;

  // ------------------------------------------------------------- disposal helpers
  function drop(group) {
    for (const o of [...group.children]) {
      group.remove(o);
      o.traverse((c) => {
        if (c.material) { const i = FAT.indexOf(c.material); if (i >= 0) FAT.splice(i, 1); c.material.map?.dispose?.(); c.material.dispose?.(); }
        if (c.isSprite) { const j = LABELS.indexOf(c); if (j >= 0) LABELS.splice(j, 1); }
        c.geometry?.dispose?.();
      });
    }
  }

  // ------------------------------------------------------------- panel
  const panel = $("explore"), body = $("ex-body");
  $("explore-btn").addEventListener("click", () => toggle(!X.open));
  $("ex-close").addEventListener("click", () => toggle(false));
  document.querySelectorAll("#ex-tabs [data-tab]").forEach((b) => b.addEventListener("click", () => tab(b.dataset.tab)));
  if (native) { $("ex-finder").classList.remove("hidden"); $("ex-finder").addEventListener("click", startFinder); }

  function toggle(open) {
    X.open = open;
    panel.classList.toggle("hidden", !open);
    $("explore-btn").classList.toggle("on", open);
    document.documentElement.classList.toggle("exploring", open);
    if (open) { tab(X.tab); $("tooltip")?.classList.add("hidden"); }      // the dome moves: an old card would point at nothing
    else { drop(overlay); stopReplay(true); }
    dispatchEvent(new Event("resize"));            // re-centre the dome for the sheet
  }
  function tab(name) {
    X.tab = name; X.sel = null;
    if (native) $("ex-finder").classList.toggle("hidden", name === "all");     // All has its own Sky Finder tile
    document.querySelectorAll("#ex-tabs [data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
    drop(overlay); stopReplay(true);
    render();
    if (name === "above") { setCam("orbit"); if (S.view === "storm") setView("sky"); if (S.planeFilter === "all") setPlaneFilter("above"); render(); peek(); return; }
    if (name === "all") return;                    // the feature grid needs no data
    const src = { tonight: "/api/tonight", learn: "/api/fleet", skyline: "/api/skyline", day: "/api/fingerprint?hours=24", alerts: "/api/alerts" }[name];
    for (const [key, url] of { tonight: [["launches", "/api/launches"], ["others", "/api/others"]], learn: [["sw", "/api/spaceweather"]] }[name] || []) extra(name, key, url);
    if (Date.now() - (X.loadedAt[name] || 0) > 60000 || !X.data[name] || X.data[name].pending) {
      api(src).then((d) => { X.data[name] = d; X.loadedAt[name] = Date.now(); if (X.tab === name) { render(); draw(); } })
        .catch((e) => { if (X.tab === name) body.innerHTML = `<p class="dim">Couldn't load this (${esc(e.message)}).</p>`; });
    } else draw();
  }
  // side data a tab shows (launches, station passes, space weather): fetched alongside, drawn when it lands
  function extra(tabName, key, url) {
    if (Date.now() - (X.loadedAt[key] || 0) < 120000 && X.data[key] && !X.data[key].pending) return;
    fetch(url).then((r) => (r.ok || r.status === 202 ? r.json() : null)).then((d) => {
      X.data[key] = d; X.loadedAt[key] = d && !d.pending ? Date.now() : 0;
      if (X.tab === tabName && X.open) { const y = body.scrollTop; render(); body.scrollTop = y; if (tabName === "tonight") draw(); }
    }).catch(() => {});
  }
  const H = { esc, when: (t) => when(t), num: (n) => Number(n || 0).toLocaleString() };
  function render() {
    body.innerHTML = ({ all: allHTML, above: aboveHTML, tonight: tonightHTML, learn: () => learnHTML(X.data.learn, X.data.sw, H), skyline: skylineHTML, day: dayHTML, alerts: alertsHTML })[X.tab]();
    if (X.tab === "above") aboveTick();
    wire();
  }
  function draw() {
    drop(overlay);
    ({ all: () => {}, above: () => {}, tonight: drawTonight, learn: () => {}, skyline: drawSkyline, day: drawDay, alerts: () => {} })[X.tab]();
    peek();
  }
  // On phones the sheet shrinks while something is drawn on the dome, so you can see it.
  function peek() { panel.classList.toggle("peek", (X.tab === "tonight" && !!X.sel) || X.tab === "skyline" || X.tab === "above" || !!X.replay); }

  // ------------------------------------------------------------- ABOVE ME: aircraft near the dish, live
  function aboveHTML() {
    return `<div class="ab-chips">${Object.entries(PLANE_FILTERS).map(([k, [n]]) => `<button data-pf="${k}">${n} <em></em></button>`).join("")}</div>
      <div id="ab-list"></div>
      <p class="dim tiny" id="ab-foot"></p>`;
  }
  function aboveTick() {
    if (window.__skyPaused || !X.open || X.tab !== "above" || !$("ab-list") || X.pressing) return;
    const rx = S.frame?.planes_rx, all = [...PLANES.values()];
    for (const b of body.querySelectorAll("[data-pf]")) {
      b.classList.toggle("on", b.dataset.pf === S.planeFilter);
      b.querySelector("em").textContent = all.filter(PLANE_FILTERS[b.dataset.pf][1]).length;
    }
    const rows = all.filter(PLANE_FILTERS[S.planeFilter][1]).sort((a, b) => a.ground_km - b.ground_km).slice(0, 40).map((o) =>
      `<button class="fd-row" data-hex="${esc(o.hex)}"><span><b><i class="ab-dot p-${planeLook(o)}"></i>${planeIcon(o)} ${esc(planeName(o))}</b><span>${[o.model, o.owner].filter(Boolean).map(esc).join(" · ") || (o.heli ? "Helicopter" : "Aircraft")}</span>
        <span>${o.alt_ft.toLocaleString()} ft · ${o.ground_km < 10 ? o.ground_km.toFixed(1) : Math.round(o.ground_km)} km ${compass(o.az)}${o.gs_kt ? ` · ${o.gs_kt} kt` : ""}</span></span></button>`);
    const none = !rx || rx.state === "none" ? NO_PLANES : rx.state === "waiting" || rx.state === "offline" ? planesWait(rx)
      : S.planeFilter === "above" ? `Nothing within ${rx.above_km || 5} km of you right now.` : "None in range right now.";
    const html = rows.join("") || `<p class="dim">${none}</p>`;
    if (X.abHtml !== html || !$("ab-list").firstChild) { X.abHtml = html; $("ab-list").innerHTML = html; }
    const foot = `${rx?.via === "adsb.fi" ? `Live data: <a href="https://adsb.fi" target="_blank" rel="noopener">adsb.fi</a>. ` : ""}Shows aircraft that send a signal. Anything with its transponder off, and most small drones, can't be seen.`;
    if (X.abFoot !== foot || !$("ab-foot").firstChild) { X.abFoot = foot; $("ab-foot").innerHTML = foot; }
  }
  setInterval(aboveTick, 1000);
  body.addEventListener("pointerdown", () => { X.pressing = true; });       // don't swap a row out from under a finger
  for (const ev of ["pointerup", "pointercancel"]) addEventListener(ev, () => setTimeout(() => { X.pressing = false; }, 60));
  body.addEventListener("click", (e) => {
    const f = e.target.closest("[data-pf]"), r = e.target.closest("[data-hex]");
    if (f) { setPlaneFilter(f.dataset.pf); X.pressing = false; aboveTick(); }
    else if (r) pinPlane(r.dataset.hex);
  });

  // ------------------------------------------------------------- TONIGHT
  const KIND = {
    train: (e) => e.fresh ? ["Launch train", `${e.count} new satellites in a line`, "eye"] : ["Satellite string", `${e.count} flying close together`, "faint"],
    low: () => ["Low flyer", "lower than usual, a little brighter", "binoculars"],
    faint: () => ["Regular pass", "a normal Starlink", "binoculars"],
    station: (e) => [e.name, e.name === "Hubble" ? "the space telescope, a steady star" : e.name === "ISS" ? "the space station, very bright" : "China's space station, bright", e.eye ? "eye" : "station"],
  };
  function evRow(e, i) {
    const [title, what, badge] = KIND[e.kind](e);
    return `<button class="ev ${X.sel === e.id ? "on" : ""}" data-ev="${esc(e.id)}">
      <span class="ev-time">${when(e.start)}</span>
      <span class="ev-main"><b>${title}</b><span>${what}: ${compass(e.start_az) === compass(e.end_az) ? `in the ${compass(e.start_az)}` : `from the ${compass(e.start_az)} to the ${compass(e.end_az)}`}, up to ${Math.round(e.max_el)}°, ${e.duration_min < 1 ? "under a minute" : `${Math.round(e.duration_min)} min`}</span></span>
      <span class="badge b-${badge}">${badge === "eye" ? "eyes" : badge === "station" ? "daylight" : badge}</span></button>`;
  }
  // ------------------------------------------------------------- All: every feature, one tap away
  function allHTML() {
    const T = [
      ["🌙", "Tonight", "What crosses your sky: the space station, launch trains, bright passes", "tab:tonight"],
      ["🔍", "Find", "Any Starlink, the ISS, Hubble, or an airplane by callsign", "find"],
      native && ["◎", "Sky Finder", "Hold your iPhone up: satellites and the beam over the camera", "finder"],
      ["🚁", "Above me", "Helicopters, planes and unidentified aircraft near you, live", "tab:above"],
      ["⏩", "Sky later", "Slide up to 12 hours ahead and see the predicted sky", "later"],
      ["🌍", "Earth view", "Every Starlink around the planet, and each one's life story", "earth"],
      ["🌧", "Weather", "Rain radar, and how much it fades your signal", "view:both"],
      ["⏪", "Rewind", "Replay the last hours of your dish's beam", "replay"],
      ["🎯", "Guess game", "Guess which satellite your dish picks next", "game"],
      ["📚", "Learn", "The fleet, space weather, satellites coming down, lessons", "tab:learn"],
      ["🌳", "Trees & roof", "What blocks your dish, mapped from its own beam", "tab:skyline"],
      ["📈", "Dish's day", "Your last 24 hours: switches, dropouts, signal", "tab:day"],
      ["🔔", "Alerts", "Get told when the station passes or your dish drops", "tab:alerts"],
      ["🔴", "Night vision", "A red screen that keeps your eyes used to the dark", "red"],
      window.__skyApp && ["🎙", "Siri", "Ask what your dish is tracking, or when the next pass is", "siri"],
      ["⚙", "Layers & settings", "Labels, places, the TV belt, airplanes on or off", "settings"],
    ].filter(Boolean);
    return `<div class="all-grid">${T.map(([ic, n, d, a]) => `<button class="all-tile" data-all="${a}"><span class="all-ic">${ic}</span><b>${n}</b><span>${d}</span></button>`).join("")}</div>`;
  }
  body.addEventListener("click", (e) => {
    const b = e.target.closest("[data-all]");
    if (!b) return;
    const [name, arg] = b.dataset.all.split(":");
    if (name === "tab") return tab(arg);
    if (name === "finder") return startFinder();
    if (name === "later") { tab("tonight"); setTimeout(() => $("later")?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" }), 350); return; }
    toggle(false); act(name, arg);
  });

  function tonightHTML() {
    const d = X.data.tonight;
    if (!d) return `<p class="dim">Working out tonight's passes…</p>`;
    if (d.pending) return `<p class="dim">The Mac is still computing passes (it does this a minute after starting). Try again shortly.</p>`;
    const now = Date.now() / 1000, sun = S.meta ? sunAzEl(now, S.meta.lat, S.meta.lon) : null;
    const tw = d.twilight || {}, next = (k) => (tw[k] || []).find((t) => t > now);
    const dark = sun && sun.el < -6
      ? `It's dark now, until <b>${clock(next("dark_until") || now)}</b>.`
      : `Sunset <b>${clock(next("sunset") || now)}</b>; dark enough from <b>${clock(next("dark_from") || now)}</b> to <b>${clock(next("dark_until") || now)}</b>.`;
    const trains = d.events.filter((e) => e.kind === "train" && e.fresh), strings = d.events.filter((e) => e.kind === "train" && !e.fresh);
    const low = d.events.filter((e) => e.kind === "low");
    const sec = (title, list, note) => list.length ? `<h4>${title}</h4>${note ? `<p class="dim tiny">${note}</p>` : ""}${list.slice(0, 8).map(evRow).join("")}` : "";
    const st = stationEvents().filter((e) => e.eye);
    return `<p class="lead">${dark}</p>
      ${laterHTML()}
      ${launchHTML()}
      ${st.length ? `<h4>Space stations &amp; Hubble</h4><p class="dim tiny">Brighter than any Starlink: a steady light gliding across the sky, no blinking. Next two days, when you could see them.</p>${st.slice(0, 6).map(evRow).join("")}` : ""}
      ${trains.length ? "" : `<p class="note">No fresh launch trains cross your dark sky in the next 24 hours. Those are the ones that look like a string of moving stars.</p>`}
      ${sec("Launch trains", trains, "Satellites from a launch in the last few weeks, still close together and low. Their orbits are the least certain: be out a few minutes early.")}
      ${sec("Low flyers", low)}
      ${sec("Satellite strings", strings)}
      ${sec("Best regular passes", d.faint, "Working Starlinks are faint (about magnitude 5 to 7): binoculars, or a very dark sky away from city lights.")}
      <p class="dim tiny">Tap a pass to draw its path on the dome. Times are when it's sunlit and at least 10° up. Worked out on the Mac from public orbit data; your location never leaves it.</p>`;
  }
  // the time slider: drag ahead up to 12 h and the dome shows the sky then (app.js setPreview)
  function laterHTML() {
    const m = S.previewMin || 0;
    return `<div class="later"><div class="later-head"><b>Sky later</b><span id="later-time">${laterLabel(m)}</span></div>
      <input type="range" id="later" min="0" max="720" step="5" value="${m}" aria-label="Show the sky up to 12 hours ahead">
      <div class="later-key dim tiny"><span>now</span><span>+3 h</span><span>+6 h</span><span>+9 h</span><span>+12 h</span></div></div>`;
  }
  function laterLabel(m) {
    if (!m) return "now";
    const t = new Date((Date.now() / 1000 + m * 60) * 1000);
    return `${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · in ${m >= 60 ? `${Math.floor(m / 60)} h ` : ""}${m % 60 ? `${m % 60} min` : ""}`.trim();
  }
  function allEvents() { const d = X.data.tonight; return d && !d.pending ? [...d.events, ...d.faint, ...stationEvents()] : stationEvents(); }
  function stationEvents() {
    return (X.data.others?.passes || []).map((p) => ({ ...p, id: `st-${p.norad_id}-${Math.round(p.start)}`, kind: "station",
      duration_min: (p.end - p.start) / 60 }));
  }
  function launchHTML() {
    const L = X.data.launches;
    if (!L || L.pending) return "";
    const n = L.upcoming.find((l) => l.net == null || l.net > Date.now() / 1000 - 1800), last = L.previous[0], out = [];
    if (n) {
      const exact = ["Minute", "Second", "Hour"].includes(n.precision);
      const t = !n.net ? "date to be set" : exact ? `${when(n.net)} · <b data-count="${n.net}"></b>`
        : n.precision === "Day" ? new Date(n.net * 1000).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })
        : `sometime in ${new Date(n.net * 1000).toLocaleDateString([], { month: "long" })}`;
      out.push(`<div class="launch"><span class="l-icon">🚀</span><div><b>Next launch: ${esc(n.name)}</b><span>${esc(n.rocket || "")}${n.site ? ` from ${esc(n.site.split(",")[0])}` : ""} · ${t}${n.satellites ? ` · ${n.satellites} satellites` : ""}${n.status && n.status !== "Go" ? ` · ${esc(n.status_text || n.status)}` : ""}</span></div></div>`);
    }
    if (last?.train_tonight) out.push(`<p class="note">The ${esc(last.name)} satellites (launched ${new Date(last.net * 1000).toLocaleDateString([], { month: "short", day: "numeric" })}) cross your dark sky as a train at <b>${when(last.train_tonight)}</b>: see Launch trains below.</p>`);
    else if (last) out.push(`<p class="dim tiny">Last launch: ${esc(last.name)}, ${new Date(last.net * 1000).toLocaleDateString([], { month: "short", day: "numeric" })}${last.in_orbit ? `, ${last.in_orbit} satellites in orbit now` : ""}. A new launch shows up here as a train once its orbit is published, usually within a day.</p>`);
    return out.join("");
  }
  function drawTonight() {
    const list = allEvents();
    const sel = list.find((e) => e.id === X.sel);
    // the three soonest, and only the next one gets a time tag: more just piles labels up near the horizon
    const show = sel ? [sel] : list.filter((e) => e.kind !== "faint").slice(0, 3);
    show.forEach((e, i) => trackLine(e, sel ? 1 : 0.45, sel || i === 0));
  }
  function trackLine(e, strength, tag = true) {
    const pts = (e.track && e.track.length > 1 ? e.track : [[e.start_az, 12], [e.max_az, e.max_el], [e.end_az, 12]]).map(([az, el]) => azel(az, el, R * 0.99));
    const curve = pts.length > 2 ? new THREE.CatmullRomCurve3(pts).getPoints(Math.max(16, pts.length * 4)) : pts;
    const col = e.kind === "train" && e.fresh ? 0xf0bd94 : e.kind === "low" ? 0xc9ced2 : e.kind === "station" ? 0xffffff : 0xa6acb2;
    const g = new THREE.Group();
    g.add(fatLine(curve, { color: col, width: 2.2 * strength + 0.6, opacity: 0.35 + 0.6 * strength, dashed: true, dash: 2.4, gap: 1.4 }));
    if (tag) {
      const head = makeLabel(`${clock(e.start)} ▸`, { color: "#140a04", bg: `rgba(240,189,148,${0.5 + 0.45 * strength})`, px: 11, weight: 700, anchorY: -0.6 });
      head.position.copy(curve[0]); g.add(head);
    }
    overlay.add(g);
  }

  // ------------------------------------------------------------- TREES & ROOF
  function skylineHTML() {
    const d = X.data.skyline;
    if (!d) return `<p class="dim">Reading your sky map…</p>`;
    const s = d.summary;
    if (!s.observed) return `<p class="note">The dish hasn't mapped enough sky yet. Give it a few hours.</p>`;
    const sectors = Object.entries(s.sectors).filter(([, v]) => v != null).sort((a, b) => b[1] - a[1]).slice(0, 2);
    const names = { N: "north", NE: "north-east", E: "east", SE: "south-east", S: "south", SW: "south-west", W: "west", NW: "north-west" };
    const hist = d.history || [];
    const change = d.week_change != null
      ? `${d.week_change > 0 ? "+" : ""}${d.week_change.toFixed(1)} points since last week${d.week_change >= 3 ? ": something grew or was built" : ""}.`
      : `Tracking since ${hist[0]?.date ?? "today"}. Week-over-week change shows after 7 days.`;
    return `<div class="bigstat"><b>${pct(s.blocked_pct)}</b><span>of the sky your dish looks at is blocked by trees or roof</span></div>
      <p class="lead">Worst ${sectors.map(([k, v]) => `toward the <b>${names[k]}</b> (${pct(v)})`).join(", ")}.</p>
      <canvas id="ex-pano" class="pano"></canvas>
      <div class="pano-key dim tiny"><span>N</span><span>E</span><span>S</span><span>W</span><span>N</span></div>
      <label class="row"><input type="checkbox" id="ex-wall" ${X.wall ? "checked" : ""}> Show the skyline on the dome</label>
      <p class="dim tiny">${change} The dish only looks above ${Math.round(d.min_el)}°, so lower obstructions don't show. Mapped from ${s.observed.toLocaleString()} sky cells.</p>`;
  }
  function drawSkyline() {
    const d = X.data.skyline; if (!d) return;
    pano(d);
    if (X.wall) overlay.add(skylineWall(d));
  }
  function skylineWall(d) {
    const g = new THREE.Group(), pos = [], top = [];
    const step = d.az_step, r = R * 0.985;
    d.silhouette.forEach((h, i) => {
      if (h <= 0) return;
      const a0 = i * step, a1 = a0 + step;
      for (let e = 0; e < h; e += 3) {
        const e1 = Math.min(h, e + 3);
        const p = [azel(a0, e, r), azel(a1, e, r), azel(a1, e1, r), azel(a0, e1, r)];
        pos.push(...p[0].toArray(), ...p[1].toArray(), ...p[2].toArray(), ...p[0].toArray(), ...p[2].toArray(), ...p[3].toArray());
      }
      top.push([azel(a0, h, r), azel(a1, h, r)]);
    });
    if (pos.length) {
      const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      g.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x0a0b0c, transparent: true, opacity: X.ar ? 0.35 : 0.72,
        side: THREE.DoubleSide, depthWrite: false })));
    }
    for (const [a, b] of top) g.add(fatLine([a, b], { color: 0xa6acb2, width: 1.6, opacity: 0.8 }));
    return g;
  }
  function pano(d) {
    const cv = $("ex-pano"); if (!cv) return;
    const dpr = Math.min(2, devicePixelRatio || 1), w = cv.clientWidth || 300, h = 110;
    cv.width = w * dpr; cv.height = h * dpr; cv.style.height = `${h}px`;
    const c = cv.getContext("2d"); c.scale(dpr, dpr);
    const x = (az) => (az / 360) * w, y = (el) => h - (el / 90) * h;
    const sky = c.createLinearGradient(0, 0, 0, h); sky.addColorStop(0, "#14171a"); sky.addColorStop(1, "#262b30");
    c.fillStyle = sky; c.fillRect(0, 0, w, h);
    c.fillStyle = "rgba(141,148,155,0.2)"; c.fillRect(0, y(d.min_el), w, h - y(d.min_el));          // the dish never looks here
    for (const [az, el, f] of d.cells) { c.fillStyle = `rgba(255,77,106,${0.25 + 0.6 * f})`; c.fillRect(x(az - d.az_step / 2), y(el + d.el_step / 2), x(d.az_step) + 0.5, (d.el_step / 90) * h + 0.5); }
    c.beginPath(); c.moveTo(0, h);
    d.silhouette.forEach((t, i) => { c.lineTo(x(i * d.az_step), y(t)); c.lineTo(x((i + 1) * d.az_step), y(t)); });
    c.lineTo(w, h); c.closePath(); c.fillStyle = "rgba(8,9,10,0.8)"; c.fill();
    c.strokeStyle = "#a6acb2"; c.lineWidth = 1.2; c.stroke();
    c.strokeStyle = "rgba(255,255,255,0.12)"; c.setLineDash([3, 4]);
    for (const el of [30, 60]) { c.beginPath(); c.moveTo(0, y(el)); c.lineTo(w, y(el)); c.stroke(); }
    c.setLineDash([]); c.fillStyle = "rgba(255,255,255,0.6)"; c.font = "10px -apple-system, sans-serif";
    c.fillText("30°", 3, y(30) - 3); c.fillText("60°", 3, y(60) - 3);
  }

  // ------------------------------------------------------------- DISH'S DAY
  function dayHTML() {
    const d = X.data.day;
    if (!d) return `<p class="dim">Gathering the day…</p>`;
    if (!d.ticks) return `<p class="note">No history yet. It builds up while the Mac is running.</p>`;
    const seen = d.ticks ? d.beam_ticks / d.ticks : 0;
    const first = Math.max(0, d.per_hour.findIndex((h) => h.ticks > 0)), hours = d.per_hour.slice(first);   // start where history starts
    const maxSw = Math.max(1, ...hours.map((h) => h.switches));
    const bars = hours.map((h, j) => {
      const i = first + j, t = d.from + i * 3600, label = new Date(t * 1000).toLocaleTimeString([], { hour: "numeric" });
      return `<i style="height:${h.ticks ? Math.max(4, (h.switches / maxSw) * 100) : 0}%" class="${h.ticks ? "" : "none"}" title="${label}: ${h.switches} switches seen"></i>`;
    }).join("");
    const covered = d.covered_hours < d.hours - 0.5 ? `The Mac has ${d.covered_hours} h of history so far (it keeps a week).` : "";
    return `<div class="stats3">
        <div><b>${d.switches_seen.toLocaleString()}</b><span>switches seen</span></div>
        <div><b>${d.satellites_matched.toLocaleString()}</b><span>satellites used</span></div>
        <div><b>${pct(seen * 100)}</b><span>of the time the beam showed</span></div></div>
      <div class="bars" aria-label="Switches seen per hour">${bars}</div>
      <div class="bars-key dim tiny"><span>${clock(d.from + first * 3600)}</span><span>switches seen per hour</span><span>now</span></div>
      ${d.top.length ? `<p class="tiny dim">Most used: ${d.top.slice(0, 3).map((t) => esc(t.name)).join(", ")}</p>` : ""}
      <div class="row gap"><button id="ex-replay" class="primary">▶ Replay the day</button><button id="ex-poster">Save poster</button></div>
      <p id="ex-replay-time" class="mono tiny dim"></p>
      <p class="dim tiny">${covered} The dish switches satellites every 15 s (about 5,760 times a day) but only reveals its beam while mapping fresh sky, so these numbers are what it showed us, not everything it did.</p>`;
  }
  function drawDay() { heat.visible = false; }
  function hourColor(t, out) {          // night indigo -> dawn violet -> midday white -> evening copper -> dusk rose
    const h = new Date(t * 1000).getHours() + new Date(t * 1000).getMinutes() / 60;
    const stops = [[0, 0x5a6cf0], [5, 0x9a7bff], [9, 0xf3f5f6], [15, 0xf0bd94], [18, 0xe0935a], [21, 0xff5fa2], [24, 0x5a6cf0]];
    for (let i = 1; i < stops.length; i++) if (h <= stops[i][0]) {
      const [h0, c0] = stops[i - 1], [h1, c1] = stops[i];
      return out.set(c0).lerp(C2.set(c1), (h - h0) / (h1 - h0));
    }
    return out.set(0x5a6cf0);
  }
  function startReplay() {
    const d = X.data.day; if (!d || !d.beams.length) return;
    stopReplay(true);
    const xyz = new Float32Array(d.beams.length * 3);
    d.beams.forEach(([, az, el], i) => azel(az, el, R * 0.985).toArray(xyz, i * 3));
    X.replay = { d, xyz, start: performance.now(), dur: 24000, line: fatLine([DISH_TOP, DISH_TOP.clone().setY(R)], { color: 0xffffff, width: 2, opacity: 0.9, additive: true }), col: new THREE.Color() };
    X.replay.line.frustumCulled = false; overlay.add(X.replay.line);
    heat.visible = true;
    $("ex-replay").textContent = "■ Stop";
    peek();
  }
  function stopReplay(clear) {
    if (X.replay?.line) { overlay.remove(X.replay.line); const i = FAT.indexOf(X.replay.line.material); if (i >= 0) FAT.splice(i, 1); }
    X.replay = null;
    if (clear) { heat.visible = false; wBegin(heat); wEnd(heat); }
    const b = $("ex-replay"); if (b) b.textContent = "▶ Replay the day";
    peek();
  }
  function stepReplay(nowMs) {
    const r = X.replay; if (!r) return;
    const k = Math.min(1, (nowMs - r.start) / r.dur), b = r.d.beams;
    const t0 = b[0][0], t1 = b[b.length - 1][0], ph = t0 + (t1 - t0) * k;
    const w = wBegin(heat);
    let last = null;
    for (let i = 0; i < b.length && b[i][0] <= ph; i++) {
      const t = b[i][0];
      w.pos[w.n * 3] = r.xyz[i * 3]; w.pos[w.n * 3 + 1] = r.xyz[i * 3 + 1]; w.pos[w.n * 3 + 2] = r.xyz[i * 3 + 2];
      const age = Math.min(1, (ph - t) / 1800);           // the last half hour glows brighter
      hourColor(t, r.col).multiplyScalar(0.35 + 0.65 * (1 - age));
      w.col[w.n * 3] = r.col.r; w.col[w.n * 3 + 1] = r.col.g; w.col[w.n * 3 + 2] = r.col.b;
      w.n++; last = b[i];
    }
    wEnd(heat);
    r.line.visible = !!last;
    if (last) { const a = r.line.geometry.attributes.instanceStart.data.array; const p = azel(last[1], last[2]); a.set([DISH_TOP.x, DISH_TOP.y, DISH_TOP.z, p.x, p.y, p.z]); r.line.geometry.attributes.instanceStart.data.needsUpdate = true; }
    const el = $("ex-replay-time"); if (el) el.textContent = `${when(ph)} · ${Math.round(k * 100)}%`;
    if (k >= 1) { stopReplay(false); if (el) el.textContent = `Whole day shown: colour = time of day (blue night, white midday, copper evening).`; }
  }

  // Poster: a looking-down sky chart of every beam position, coloured by time of day.
  async function poster() {
    const d = X.data.day; if (!d) return;
    const sk = X.data.skyline || await api("/api/skyline").catch(() => null);
    const W = 1080, H = 1350, cx = W / 2, cy = 600, rad = 430;
    const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
    const c = cv.getContext("2d");
    const bg = c.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, "#060708"); bg.addColorStop(1, "#14171a");
    c.fillStyle = bg; c.fillRect(0, 0, W, H);
    const P = (az, el) => { const rr = rad * (1 - el / 90); return [cx + rr * Math.sin(az * deg), cy - rr * Math.cos(az * deg)]; };
    c.strokeStyle = "rgba(224,147,90,0.7)"; c.lineWidth = 2; c.beginPath(); c.arc(cx, cy, rad, 0, Math.PI * 2); c.stroke();
    c.strokeStyle = "rgba(141,148,155,0.3)"; c.lineWidth = 1.5;
    for (const el of [30, 60]) { c.beginPath(); c.arc(cx, cy, rad * (1 - el / 90), 0, Math.PI * 2); c.stroke(); }
    if (sk) {                                       // blocked sky as grey wedges
      for (const [az, el, f] of sk.cells) {
        if (f < 0.5) continue;
        const [x, y] = P(az, el); c.fillStyle = `rgba(74,80,86,${0.5 + 0.4 * f})`;
        c.beginPath(); c.arc(x, y, 9 * (1 - el / 120), 0, Math.PI * 2); c.fill();
      }
    }
    const geo = S.meta?.geo_arc || [];
    if (geo.length > 1) { c.strokeStyle = "rgba(255,226,122,0.75)"; c.setLineDash([10, 8]); c.lineWidth = 2.5; c.beginPath(); geo.forEach(([az, el], i) => { const [x, y] = P(az, el); i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.stroke(); c.setLineDash([]); }
    c.globalCompositeOperation = "lighter";
    for (const [t, az, el] of d.beams) {
      const [x, y] = P(az, el); hourColor(t, C);
      c.fillStyle = `rgba(${C.r * 255 | 0},${C.g * 255 | 0},${C.b * 255 | 0},0.33)`;
      c.beginPath(); c.arc(x, y, 3.2, 0, Math.PI * 2); c.fill();
    }
    c.globalCompositeOperation = "source-over";
    c.fillStyle = "#c9ced2"; c.font = "700 30px -apple-system, Helvetica, sans-serif"; c.textAlign = "center"; c.textBaseline = "middle";
    for (const [t, az] of [["N", 0], ["E", 90], ["S", 180], ["W", 270]]) { const [x, y] = P(az, -9); c.fillStyle = t === "N" ? "#ff4d6a" : "#c9ced2"; c.fillText(t, x, y); }
    c.textAlign = "left"; c.textBaseline = "alphabetic";
    c.fillStyle = "#e0935a"; c.font = "600 26px -apple-system, Helvetica, sans-serif"; c.fillText("SKY DOME", 70, 1120);
    c.fillStyle = "#f3f5f6"; c.font = "700 52px -apple-system, Helvetica, sans-serif";
    c.fillText(new Date(d.to * 1000).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" }), 70, 1180);
    c.fillStyle = "#a6acb2"; c.font = "400 28px -apple-system, Helvetica, sans-serif";
    c.fillText(`${d.switches_seen.toLocaleString()} satellite switches seen · ${d.satellites_matched.toLocaleString()} satellites · ${d.beams.length.toLocaleString()} beam positions`, 70, 1228);
    c.fillStyle = "#8d949b"; c.font = "400 22px -apple-system, Helvetica, sans-serif";
    c.fillText("Where one Starlink dish pointed over a day, seen from above. Colour is the time of day,", 70, 1278);
    c.fillText("grey is trees and roof, and the dashed arc is where TV satellites sit.", 70, 1308);
    const name = `sky-dome-${new Date(d.to * 1000).toISOString().slice(0, 10)}.png`;
    const url = cv.toDataURL("image/png");
    if (native) native.postMessage({ type: "share", name, dataURL: url });
    else { const a = document.createElement("a"); a.href = url; a.download = name; a.click(); }
  }

  // ------------------------------------------------------------- ALERTS
  const ALERTS = [["offline", "Dish stops answering", "and when it's back"], ["train", "Launch train overhead", "20 min before a fresh train crosses your dark sky"],
    ["bright", "Space station overhead", "10 min before the ISS, Tiangong or Hubble crosses your dark sky where you can see it"],
    ["skyline", "More sky blocked", "if trees or roof grow 3+ points in a week"],
    ["overhead", "Something circling above you", "an aircraft going round within 5 km, or a helicopter that stays 6 minutes"], ["rain", "Rain fade (beta)", "off until it's been checked against real rain"]];
  function alertsHTML() {
    const d = X.data.alerts;
    if (!d) return `<p class="dim">Loading…</p>`;
    const p = d.push;
    let status;
    if (p.demo) status = `This is the demo. With your own dish server, the Mac sends these to your iPhone as notifications.`;
    else if (!p.key_present) status = `Alerts collect in the list below. Phone notifications need an Apple push key on the Mac that matches the app, so they work with an iPhone app you build yourself (README, "Alerts setup").`;
    else if (!p.devices) status = native ? `Push is set up on the Mac. Turn it on for this iPhone:` : `Push is set up. Open Sky Dome on your iPhone and turn on alerts there.`;
    else status = `${p.devices} iPhone${p.devices > 1 ? "s" : ""} will get alerts.`;
    return `<p class="lead">${status}</p>
      ${native && !p.demo && p.key_present ? `<button id="ex-push" class="primary">Turn on alerts on this iPhone</button><p id="ex-push-note" class="dim tiny"></p>` : ""}
      <h4>Tell me when</h4>
      ${ALERTS.map(([k, t, sub]) => `<label class="row alert-row"><input type="checkbox" data-pref="${k}" ${d.prefs[k] ? "checked" : ""}><span><b>${t}</b><span class="dim tiny">${sub}</span></span></label>`).join("")}
      <div class="row gap"><button id="ex-test" ${p.key_present && p.devices ? "" : "disabled"}>Send a test</button></div>
      <h4>Recent</h4>
      ${d.log.length ? d.log.map((r) => `<div class="logrow"><span class="ev-time">${when(r.t)}</span><span><b>${esc(r.title)}</b><span class="dim tiny">${esc(r.body)}${r.pushed ? "" : " (not pushed: " + esc((r.result?.errors || []).join(", ") || "no phone") + ")"}</span></span></div>`).join("") : `<p class="dim tiny">Nothing yet.</p>`}`;
  }
  // Sky Dome 1.1 and later: count a pass down on the Lock Screen (a Live Activity). The app says it can by
  // setting window.__skyApp before the page loads; 1.0 can't, so it never sees the button.
  function laButton(row) {
    body.querySelector(".ev-la")?.remove();
    const e = allEvents().find((x) => x.id === X.sel), now = Date.now() / 1000;
    if (!e || !native || !window.__skyApp?.liveActivity || e.end < now || e.end > now + 7.5 * 3600) return;   // iOS ends a Live Activity after 8 h
    const btn = document.createElement("button");
    btn.className = "ex-cta ev-la";
    btn.textContent = "⏱ Count down on my Lock Screen";
    btn.addEventListener("click", () => {
      const [title] = KIND[e.kind](e);
      native.postMessage({ type: "activity-start", name: title.replace(/<[^>]+>/g, ""), kind: e.kind, start: e.start, end: e.end,
        max_el: Math.round(e.max_el), from: compass(e.start_az), to: compass(e.end_az) });
      btn.textContent = "Starting…"; btn.disabled = true;
    });
    row.after(btn);
  }
  window.__skyNative = (m) => {        // replies from the iPhone app
    if (m.type === "activity") {
      const b = body.querySelector(".ev-la");
      if (b) b.textContent = { started: "On your Lock Screen ✓", off: "Live Activities are off: iPhone Settings → Sky Dome", error: `Couldn't start it: ${m.detail || "unknown error"}` }[m.state] || m.state;
    } else if (m.type === "push-status") {
      X.pushHere = m;
      const n = $("ex-push-note"), b = $("ex-push");
      if (b && m.registered) { b.textContent = "Register this iPhone again"; b.className = ""; }
      if (n) n.textContent = m.registered ? (m.auth === "authorized" ? "This iPhone is registered for alerts." : "This iPhone was registered, but notifications are off in iPhone Settings → Sky Dome.") : "";
    } else if (m.type === "push") {
      const n = $("ex-push-note"); if (n) n.textContent = { registered: "This iPhone is registered for alerts.", denied: "Notifications are off for Sky Dome: turn them on in iPhone Settings → Sky Dome → Notifications.", error: `Couldn't register: ${m.detail || "unknown error"}` }[m.state] || m.state;
      if (m.state === "registered") { X.loadedAt.alerts = 0; if (X.tab === "alerts") tab("alerts"); }
    } else if (m.type === "share") { const el = $("ex-replay-time"); if (el && m.state) el.textContent = m.state === "done" ? "Poster saved." : ""; }
  };

  // ------------------------------------------------------------- wiring per render
  function wire() {
    body.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => act(b.dataset.act, b.dataset.arg)));
    body.querySelectorAll("[data-lesson]").forEach((b) => b.addEventListener("click", () => act(...LESSONS[+b.dataset.lesson].act)));
    tick();
    if (X.sel) { const row = [...body.querySelectorAll("[data-ev]")].find((b) => b.dataset.ev === X.sel); if (row) laButton(row); }   // after a re-render
    body.querySelectorAll("[data-ev]").forEach((b) => b.addEventListener("click", () => {
      X.sel = X.sel === b.dataset.ev ? null : b.dataset.ev;
      body.querySelectorAll("[data-ev]").forEach((x) => x.classList.toggle("on", x.dataset.ev === X.sel));
      laButton(b);
      draw();
    }));
    $("ex-wall")?.addEventListener("change", (e) => { X.wall = e.target.checked; draw(); });
    $("later")?.addEventListener("input", (e) => { const m = +e.target.value; $("later-time").textContent = laterLabel(m); act("later", m); });
    $("ex-replay")?.addEventListener("click", () => (X.replay ? stopReplay(false) : startReplay()));
    $("ex-poster")?.addEventListener("click", poster);
    if ($("ex-push")) native.postMessage({ type: "push-status" });          // is THIS iPhone the registered one?
    $("ex-push")?.addEventListener("click", () => { native.postMessage({ type: "push-enable" }); const n = $("ex-push-note"); if (n) n.textContent = "Asking iOS…"; });
    $("ex-test")?.addEventListener("click", async (e) => { e.target.disabled = true; await api("/api/alerts/test", { method: "POST" }).catch(() => {}); X.loadedAt.alerts = 0; tab("alerts"); });
    body.querySelectorAll("[data-pref]").forEach((c) => c.addEventListener("change", () => {
      api("/api/alerts/prefs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ [c.dataset.pref]: c.checked }) })
        .then((r) => { if (X.data.alerts) X.data.alerts.prefs = r.prefs; }).catch(() => { c.checked = !c.checked; });
    }));
  }

  // ------------------------------------------------------------- SKY FINDER (camera overlay, iPhone app only)
  const AR = { q: new THREE.Quaternion(), target: new THREE.Quaternion(), m: new THREE.Matrix4(), have: false,
    xs: new THREE.Vector3(), ys: new THREE.Vector3(), zs: new THREE.Vector3(), fov: 65, orient: 0, loc: null, hint: 0 };
  let saved = null;
  function startFinder() {
    toggle(false);
    native.postMessage({ type: "ar-start" });
    $("ar-hint").textContent = "Starting the camera…";
  }
  function enterAR(m) {
    if (X.ar) return;
    X.ar = true; AR.have = false; AR.fov = m.fov || 65; AR.since = performance.now();
    saved = { pos: camera.position.clone(), target: controls.target.clone(), fov: camera.fov, view: S.view,
      vis: new Map(), clear: renderer.getClearAlpha() };
    setView("sky");
    controls.enabled = false;
    document.documentElement.classList.add("ar");
    renderer.setClearColor(0x000000, 0);
    camera.clearViewOffset();
    camera.position.set(0, 0, 0);
    BEAM_FROM.set(0, -14, 0);          // the beam rises from below the screen toward the satellite
    buildAR();
    if (X.data.tonight && !X.data.tonight.pending) for (const e of allEvents().filter((e) => e.kind !== "faint" && e.start - Date.now() / 1000 < 3 * 3600).slice(0, 4)) trackLine(e, 0.8);
    $("ar-hint").textContent = "Hold your iPhone up to the sky.";
  }
  function exitAR(fromNative) {
    if (!X.ar) return;
    X.ar = null;
    if (!fromNative && native) native.postMessage({ type: "ar-stop" });
    document.documentElement.classList.remove("ar");
    renderer.setClearColor(0x060708, 1);
    BEAM_FROM.copy(DISH_TOP);
    for (const o of [G.skybox, G.ground, G.grid, G.compassRim, G.dish, G.pad, G.you]) if (o) o.visible = true;   // the rest follow the view each frame
    drop(arGroup); arGroup.visible = false; drop(overlay);
    camera.fov = saved.fov; camera.position.copy(saved.pos); controls.target.copy(saved.target); camera.up.set(0, 1, 0);
    camera.updateProjectionMatrix();
    controls.enabled = true;
    setView(saved.view);
    for (const p of [G.sats, G.tails, G.trails, G.obs]) p.material.size = p.userData.baseSize ?? p.material.size;
    dispatchEvent(new Event("resize"));
  }
  $("ar-done").addEventListener("click", () => exitAR(false));
  function buildAR() {
    drop(arGroup); arGroup.visible = true;
    const pts = []; for (let a = 0; a <= 360; a += 2) pts.push(azel(a, 0, R));
    arGroup.add(fatLine(pts, { color: 0xe0935a, width: 1.5, opacity: 0.7 }));
    for (const el of [30, 60]) { const p = []; for (let a = 0; a <= 360; a += 3) p.push(azel(a, el, R)); arGroup.add(fatLine(p, { color: 0x9aa1a7, width: 1, opacity: 0.3 })); }
    for (let az = 0; az < 360; az += 45) {
      const name = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][az / 45];
      const l = makeLabel(name, { color: az === 0 ? "#ff4d6a" : "#e3e6e8", px: az % 90 ? 12 : 16, weight: 700, anchorY: -0.3 });
      l.position.copy(azel(az, 0.5, R)); arGroup.add(l);
    }
    AR.places = [];
    if (S.meta) for (const p of PLACES) {            // well-known places just above the horizon, in their real direction
      if (!p.major || p.kind === "w") continue;
      const { km, az } = bearingKm(S.meta.lat, S.meta.lon, p.lat, p.lon);
      if (km < 25 || km > 900) continue;
      const l = makeLabel(`${p.name.replace(/^the /, "")} · ${Math.round(km / 10) * 10} km`, { color: "#b7bdc3", px: 10, weight: 500, anchorY: -1.6 });
      l.position.copy(azel(az, 0.5, R)); arGroup.add(l);
      AR.places.push({ sp: l, pri: labelPriority(p) });
    }
    AR.places.sort((a, b) => b.pri - a.pri);
    AR.sun = makeLabel("☀ Sun", { color: "#1b1400", bg: "rgba(255,214,102,0.95)", px: 12, weight: 700 }); arGroup.add(AR.sun);
    AR.moon = makeLabel("☾ Moon", { color: "#0b0d0f", bg: "rgba(243,245,246,0.95)", px: 12, weight: 700 }); arGroup.add(AR.moon);
    if (X.data.skyline) arGroup.add(skylineWall(X.data.skyline));
    else api("/api/skyline").then((d) => { X.data.skyline = d; if (X.ar) arGroup.add(skylineWall(d)); }).catch(() => {});
    for (const p of [G.sats, G.tails, G.trails, G.obs]) { p.userData.baseSize ??= p.material.size; p.material.size = p.userData.baseSize * 0.5; }
  }
  // Native sends the phone's axes in a true-north frame (N, W, Up), 60 times a second.
  window.__skyAR = (m) => {
    if (m.type === "start") enterAR(m);
    else if (m.type === "stop") exitAR(true);
    else if (m.type === "pose") {
      const [xn, xw, xu, yn, yw, yu, zn, zw, zu] = m.a;
      AR.xs.set(-xw, xu, -xn); AR.ys.set(-yw, yu, -yn); AR.zs.set(-zw, zu, -zn);      // (N,W,U) -> scene (x east, y up, z south)
      AR.orient = m.o || 0; AR.fov = m.f || AR.fov; AR.trueNorth = m.t !== false;
      if (AR.orient) {                    // the page is rotated with the phone: screen axes = device axes turned about z
        const s = AR.orient > 0 ? 1 : -1, x = AR.xs.clone(), y = AR.ys.clone();
        AR.xs.copy(y).multiplyScalar(-s); AR.ys.copy(x).multiplyScalar(s);
      }
      AR.m.makeBasis(AR.xs, AR.ys, AR.zs); AR.target.setFromRotationMatrix(AR.m);
      if (!AR.have) AR.q.copy(AR.target); AR.have = true;
    } else if (m.type === "location") AR.loc = m;
    else if (m.type === "error") { $("ar-hint").textContent = m.detail; AR.hint = performance.now() + 4000; }   // keep it up a few seconds
  };
  function arFrame(dt, nowMs) {
    for (const o of [G.skybox, G.ground, G.grid, G.compassRim, G.dish, G.pad, G.ping, G.you, G.radar, G.radarFrame, G.storm, G.stormTips, G.cellFade, G.cov, G.places, G.drop, G.dropDot])
      if (o) o.visible = false;
    if (!AR.have) return;
    AR.q.slerp(AR.target, 1 - Math.exp(-dt / 0.045));
    camera.quaternion.copy(AR.q); camera.position.set(0, 0, 0);
    const w = innerWidth, h = innerHeight;
    const vf = h >= w ? AR.fov : 2 * Math.atan(Math.tan(AR.fov * deg / 2) * h / w) / deg;
    if (Math.abs(camera.fov - vf) > 0.05) { camera.fov = vf; camera.updateProjectionMatrix(); for (const l of LABELS) scaleLabel(l); }
    if (AR.places && nowMs - (AR.dc || 0) > 200) { AR.dc = nowMs; declutter(AR.places); }
    if (nowMs - AR.hint > 500) {
      AR.hint = nowMs;
      const t = Date.now() / 1000, lat = S.meta?.lat, lon = S.meta?.lon;
      if (lat != null) {
        const sun = sunAzEl(t, lat, lon), moon = moonAzEl(t, lat, lon);
        AR.sun.visible = sun.el > -2; AR.sun.position.copy(azel(sun.az, sun.el, R * 0.97));
        AR.moon.visible = moon.el > -2; AR.moon.position.copy(azel(moon.az, moon.el, R * 0.97));
        let hint;
        const f = S.frame, lock = f?.lock;
        if (window.__skyDemo && AR.loc && distKm(AR.loc.lat, AR.loc.lon, lat, lon) > 50) hint = "Demo: this is the sky over a park in Atlanta, not the sky where you are.";
        else if (AR.loc && distKm(AR.loc.lat, AR.loc.lon, lat, lon) > 50) hint = `You're ${Math.round(distKm(AR.loc.lat, AR.loc.lon, lat, lon))} km from your dish: this is the sky over your dish, not here.`;
        else if (!AR.trueNorth) hint = "Compass is using magnetic north (allow location for true north): about 7° off.";
        else if (moon.el > 5 && nowMs - AR.since < 10000) hint = "Check the fit: the Moon label should sit on the Moon. Wave the phone in a figure 8 if it's off.";
        else if (lock) hint = `Your dish is on ${lock.name}: follow the beam, ${Math.round(lock.el)}° up toward the ${compass(lock.az)}.`;
        else hint = "Red = blocked sky, grey line = your treeline, dashed yellow = TV satellites. Tap a dot for its name.";
        $("ar-hint").textContent = hint;
      }
    }
  }

  // launch countdowns
  function tick() {
    const now = Date.now() / 1000;
    body.querySelectorAll("[data-count]").forEach((el) => {
      const s = +el.dataset.count - now, d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = Math.floor(s % 60);
      el.textContent = s < 0 ? "liftoff time" : d ? `in ${d} d ${h} h` : h ? `in ${h} h ${m} min` : `in ${m}:${String(sec).padStart(2, "0")}`;
    });
  }
  setInterval(() => X.open && tick(), 1000);
  // a pass you picked in Tonight: one tap on the iPhone as it rises (whether or not the panel is open)
  setInterval(() => {
    const e = X.sel && allEvents().find((x) => x.id === X.sel), now = Date.now() / 1000;
    if (!e || X.tapped === e.id || e.start > now || e.start < now - 5) return;
    X.tapped = e.id; window.__skyHaptic?.("pass");
  }, 1000);

  // ------------------------------------------------------------- per frame (called by app.js before render)
  function frame(dt, nowMs) {
    if (X.replay) stepReplay(nowMs);
    if (X.ar) arFrame(dt, nowMs);
  }
  return { frame, get ar() { return !!X.ar; }, get exploring() { return X.open; }, close: () => toggle(false), toggle: () => toggle(!X.open),
    open: (name) => { if (!X.open) { X.tab = name || X.tab; toggle(true); } else tab(name || X.tab); },
    syncAbove: () => { if (X.tab === "above") aboveTick(); },
    syncLater: () => { const r = $("later"); if (r) { r.value = 0; $("later-time").textContent = laterLabel(0); } } };
}

// ------------------------------------------------------------- sky positions (low precision, ~0.5°)
const D = Math.PI / 180;
function jdOf(t) { return t / 86400 + 2440587.5; }
function toAzEl(ra, dec, t, lat, lon) {
  const lst = (280.46061837 + 360.98564736629 * (jdOf(t) - 2451545) + lon) * D;
  const H = lst - ra, phi = lat * D;
  const el = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.cos(dec) * Math.sin(H), Math.sin(dec) * Math.cos(phi) - Math.cos(dec) * Math.cos(H) * Math.sin(phi));
  return { az: ((az / D) % 360 + 360) % 360, el: el / D };
}
export function sunAzEl(t, lat, lon) {
  const n = jdOf(t) - 2451545, L = (280.460 + 0.9856474 * n) * D, g = (357.528 + 0.9856003 * n) * D;
  const lam = L + 1.915 * D * Math.sin(g) + 0.020 * D * Math.sin(2 * g), eps = (23.439 - 0.0000004 * n) * D;
  return toAzEl(Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)), Math.asin(Math.sin(eps) * Math.sin(lam)), t, lat, lon);
}
export function moonAzEl(t, lat, lon) {
  const T = (jdOf(t) - 2451545) / 36525;
  const Lp = 218.3164477 + 481267.88123421 * T, Dm = (297.8501921 + 445267.1114034 * T) * D;
  const M = (357.5291092 + 35999.0502909 * T) * D, Mp = (134.9633964 + 477198.8675055 * T) * D, F = (93.2720950 + 483202.0175233 * T) * D;
  const lonE = (Lp + 6.289 * Math.sin(Mp) + 1.274 * Math.sin(2 * Dm - Mp) + 0.658 * Math.sin(2 * Dm) + 0.214 * Math.sin(2 * Mp)
    - 0.186 * Math.sin(M) - 0.114 * Math.sin(2 * F)) * D;
  const latE = (5.128 * Math.sin(F) + 0.281 * Math.sin(Mp + F) + 0.278 * Math.sin(Mp - F) + 0.173 * Math.sin(2 * Dm - F)) * D;
  const dist = 385001 - 20905 * Math.cos(Mp) - 3699 * Math.cos(2 * Dm - Mp) - 2956 * Math.cos(2 * Dm);
  const eps = 23.439 * D;
  const ra = Math.atan2(Math.sin(lonE) * Math.cos(eps) - Math.tan(latE) * Math.sin(eps), Math.cos(lonE));
  const dec = Math.asin(Math.sin(latE) * Math.cos(eps) + Math.cos(latE) * Math.sin(eps) * Math.sin(lonE));
  const p = toAzEl(ra, dec, t, lat, lon);
  p.el -= Math.asin(6378 / dist * Math.cos(p.el * D)) / D;       // seen from the ground, not Earth's centre
  return p;
}
function distKm(a1, o1, a2, o2) {
  const h = Math.sin((a2 - a1) * D / 2) ** 2 + Math.cos(a1 * D) * Math.cos(a2 * D) * Math.sin((o2 - o1) * D / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
