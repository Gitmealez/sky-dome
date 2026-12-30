// Demo mode: the whole page runs without a server or dish. The iPhone app's "Try the demo" (the
// skydome-demo: scheme) and ?demo=1 turn it on. Everything comes from demo/data.json (tools/make_demo.py):
// a public park, a made-up backyard and dish, and the public Starlink orbits, moved live here. Nothing in
// it is the real dish's data or location. It must load before app.js (index.html lists it first).
// The live demo: when LIVE_URL's relay (relay/worker.js) has a fresh feed from the developer's dish, the dome
// moves to that dish's area (rounded to about 10 km by the Mac) and follows its real satellite link. The relay
// only carries the area, online, signal, the satellite it's on and recent switches; the sky is computed here.
// Trees & roof, Tonight and the dish's day stay the made-up samples. ?madeup=1 skips the live feed.
// ?embed=1 is the demo for another website's page (an iframe): always the made-up dish, no live feed, no
// first-run guide or "New" note, and it doesn't trap the host page's scrolling (app.js). Any folder works.
const Q = new URLSearchParams(location.search), EMBED = Q.has("embed");
const ON = location.protocol === "skydome-demo:" || Q.has("demo") || EMBED;
const LIVE_URL = "https://sky-dome-relay.oatmeal-hand.workers.dev";   // the live-demo relay (relay/); empty = always the made-up dish

if (ON) {
  window.__skyDemo = true;
  window.__skyEmbed = EMBED;
  document.documentElement.classList.add("demo");
  const D2R = Math.PI / 180, R2D = 180 / Math.PI;
  const realFetch = window.fetch.bind(window);
  let data, E, E1, EO, obs, enuM, geo, env, observed, frames = 0, eventsTotal = 0;
  const trail = new Map();           // map cell -> { t, snr } written by the beam
  const handoffs = [], fades = [];
  const localLog = [];
  let slot = null, lockIdx = null, lockStart = 0, lockErr = 0, runner = 0, prev = null, satsCache = null, satsT = 0;
  let live = null, idIndex = new Map();   // the developer's dish feed, when the demo is live
  const uptime0 = 3 * 86400 + 7 * 3600 + 1234;
  const t0 = Date.now() / 1000;

  // ---------------------------------------------------------------- geometry
  const gmst = (t) => {                       // same formula as sgp4's gstime (IAU-82)
    const tut1 = (t / 86400 + 2440587.5 - 2451545.0) / 36525.0;
    let g = -6.2e-6 * tut1 ** 3 + 0.093104 * tut1 ** 2 + (876600.0 * 3600 + 8640184.812866) * tut1 + 67310.54841;
    g = ((g * D2R) / 240.0) % (2 * Math.PI);
    return g < 0 ? g + 2 * Math.PI : g;
  };
  function observer(lat, lon, altKm) {
    const a = 6378.137, e2 = 0.00669438, p = lat * D2R, l = lon * D2R;
    const n = a / Math.sqrt(1 - e2 * Math.sin(p) ** 2);
    const o = [(n + altKm) * Math.cos(p) * Math.cos(l), (n + altKm) * Math.cos(p) * Math.sin(l), (n * (1 - e2) + altKm) * Math.sin(p)];
    const m = [[-Math.sin(l), Math.cos(l), 0],
      [-Math.sin(p) * Math.cos(l), -Math.sin(p) * Math.sin(l), Math.cos(p)],
      [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)]];
    return [o, m];
  }
  const enuOf = (az, el) => [Math.cos(el * D2R) * Math.sin(az * D2R), Math.cos(el * D2R) * Math.cos(az * D2R), Math.sin(el * D2R)];
  // The made-up backyard (same shape as tools/make_demo.py's horizon()).
  function horizon(az) {
    az = ((az % 360) + 360) % 360;
    const bump = (c, w, h) => { const d = Math.abs(((az - c + 540) % 360) - 180); return h * Math.max(0, Math.cos(Math.min(d / w, 1) * Math.PI / 2)) ** 1.5; };
    const roof = ((az - 62 + 360) % 360) < 60 ? 23 : 0;
    return Math.max(12, bump(318, 34, 38), bump(212, 22, 21), bump(160, 10, 17), roof)
      + 1.6 * Math.sin(az * D2R * 7) + 1.1 * Math.sin(az * D2R * 13 + 1.0);
  }
  function cellFor(az, el) {                  // zenith-centred polar grid (tools/make_demo.py grid())
    const n = data.grid.n, half = (n - 1) / 2, rho = (90 - el) / data.grid.max_theta;
    if (rho > 1) return null;
    const c = Math.round(half + rho * Math.sin(az * D2R) * half), r = Math.round(half - rho * Math.cos(az * D2R) * half);
    return r * n + c;
  }
  function cellAzEl(idx) {
    const n = data.grid.n, half = (n - 1) / 2, r = Math.floor(idx / n), c = idx % n;
    const x = (c - half) / half, y = (half - r) / half;
    return [((Math.atan2(x, y) * R2D) + 360) % 360, 90 - Math.hypot(x, y) * data.grid.max_theta];
  }

  // Every satellite's position at time t (circular orbits from the public elements).
  function positions(t) {
    const g = gmst(t), cg = Math.cos(g), sg = Math.sin(g), n = E.ids.length;
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = posOf(i, t, cg, sg);
    return out;
  }
  function posOf(i, t, cg, sg, E = E1) {
    const dt = t - E.t0;
    {
      const inc = E.inc[i] * D2R, om = (E.raan[i] + (E.odot[i] / 86400) * dt) * D2R, u = (E.u[i] + E.udot[i] * dt) * D2R, r = E.r[i];
      const cu = Math.cos(u), su = Math.sin(u), co = Math.cos(om), so = Math.sin(om), ci = Math.cos(inc), si = Math.sin(inc);
      const xi = r * (co * cu - so * su * ci), yi = r * (so * cu + co * su * ci), z = r * su * si;
      const x = cg * xi + sg * yi, y = -sg * xi + cg * yi;
      const dx = x - obs[0], dy = y - obs[1], dz = z - obs[2];
      const ee = enuM[0][0] * dx + enuM[0][1] * dy + enuM[0][2] * dz;
      const nn = enuM[1][0] * dx + enuM[1][1] * dy + enuM[1][2] * dz;
      const uu = enuM[2][0] * dx + enuM[2][1] * dy + enuM[2][2] * dz;
      const rng = Math.hypot(ee, nn, uu);
      return { i, x, y, z, rng, az: ((Math.atan2(ee, nn) * R2D) + 360) % 360, el: Math.asin(uu / rng) * R2D };
    }
  }
  const satRow = (p) => ({
    norad_id: E.ids[p.i], name: E.names[p.i], az: +p.az.toFixed(3), el: +p.el.toFixed(3),
    range_km: +p.rng.toFixed(1), alt_km: +(Math.hypot(p.x, p.y, p.z) - 6378.137).toFixed(1),
    sub_lat: +(Math.atan2(p.z, Math.hypot(p.x, p.y) * (1 - 0.00669438)) * R2D).toFixed(2),
    sub_lon: +(Math.atan2(p.y, p.x) * R2D).toFixed(2),
  });
  const geoFar = (az, el) => { const v = enuOf(az, el); let best = -1; for (const g of geo) best = Math.max(best, v[0] * g[0] + v[1] * g[1] + v[2] * g[2]); return Math.acos(Math.min(1, best)) * R2D > 15; };

  // The time slider: the sky at time t, like /api/sky_at (Sun from the almanac formula, Earth's shadow as a cylinder).
  function sunEcef(t) {
    const n = t / 86400 + 2440587.5 - 2451545, L = ((280.460 + 0.9856474 * n) % 360) * D2R, g = ((357.528 + 0.9856003 * n) % 360) * D2R;
    const lam = L + 1.915 * D2R * Math.sin(g) + 0.020 * D2R * Math.sin(2 * g), eps = (23.439 - 0.0000004 * n) * D2R;
    const xi = Math.cos(lam), yi = Math.cos(eps) * Math.sin(lam), z = Math.sin(eps) * Math.sin(lam), G = gmst(t);
    return [Math.cos(G) * xi + Math.sin(G) * yi, -Math.sin(G) * xi + Math.cos(G) * yi, z];
  }
  function skyAt(t) {
    const a = positions(t), b = positions(t + 20), sun = sunEcef(t), up = enuM[2];
    const sunEl = Math.asin(sun[0] * up[0] + sun[1] * up[1] + sun[2] * up[2]) * R2D;
    const sats = [];
    for (let k = 0; k < a.length; k++) {
      const p = a[k];
      if (p.el < 10) continue;                     // what the dome shows
      const d = p.x * sun[0] + p.y * sun[1] + p.z * sun[2];
      const perp = Math.hypot(p.x - d * sun[0], p.y - d * sun[1], p.z - d * sun[2]);
      sats.push([E.ids[p.i], E.names[p.i], +p.az.toFixed(2), +p.el.toFixed(2), +b[k].az.toFixed(2), +b[k].el.toFixed(2), d > 0 || perp > 6421]);
    }
    const others = [];
    if (EO) {
      const g = gmst(t), cg = Math.cos(g), sg = Math.sin(g);
      for (let i = 0; i < EO.ids.length; i++) { const q = posOf(i, t, cg, sg, EO); if (q.el >= 10) others.push([EO.ids[i], EO.names[i], +q.az.toFixed(2), +q.el.toFixed(2), EO.group[i], EO.label[i] || null]); }
    }
    return { t, sun_el: +sunEl.toFixed(1), dark: sunEl < -6, sats, others };
  }

  // ---------------------------------------------------------------- the made-up dish
  function pickSatellite(pos) {
    if (Math.random() < 0.08) return null;              // sometimes no satellite clearly matches
    let best = null, score = -1e9;
    for (const p of pos) {
      if (p.el < 30 || p.el <= horizon(p.az) + 4 || !geoFar(p.az, p.el) || E.dtc[p.i] || E.alt[p.i] < 300) continue;
      const s = p.el + 12 * Math.cos(p.az * D2R) + Math.random() * 14;
      if (s > score) { score = s; best = p.i; }
    }
    return best;
  }
  function frame() {
    const t = Date.now() / 1000;
    if (live && !liveFresh(t)) {                 // stale: say so, then after a minute go back to the made-up dish
      live.staleSince ??= t;
      if (t - live.staleSince > 60) { const u = new URL(location.href); u.searchParams.set("madeup", "1"); location.replace(u.href); }
      return { type: "status", t, dish_ok: false, error: "The developer's dish isn't sending right now" };
    }
    if (live) live.staleSince = null;
    const pos = positions(t);
    let s = Math.floor((t - 12) / 15), slotStart = 12 + s * 15;
    if (live) {                                  // follow the real dish: its satellite, signal and switches
      const id = live.lock?.id ?? live.guess, i = id != null ? idIndex.get(id) : undefined;
      lockIdx = i ?? null; lockStart = live.lock?.since ?? t; slot = s; slotStart = live.lock ? lockStart - 3 : t - 1.5;   // a guess: beam, no lock
      if (lockErr === 0) { lockErr = 0.6; runner = 3.4; }
      handoffs.length = 0;
      for (const w of live.switches || []) handoffs.push({ t: w.t, from_id: w.from, from_name: nameOf(w.from), to_id: w.to, to_name: nameOf(w.to), duration_s: 14, err_deg: 0.6 });
    } else if (s !== slot) {
      const next = pickSatellite(pos);
      if (next != null && lockIdx != null && prev === slot && next !== lockIdx) {
        handoffs.push({ t: +(slotStart + 1).toFixed(2), from_id: E.ids[lockIdx], from_name: E.names[lockIdx], to_id: E.ids[next], to_name: E.names[next],
          duration_s: +(14 - Math.random()).toFixed(1), err_deg: +(0.4 + Math.random() * 0.9).toFixed(2) });
        while (handoffs.length > 8) handoffs.shift();
      }
      prev = next != null ? s : null;
      slot = s; lockIdx = next; lockStart = slotStart + 1;
      lockErr = 0.35 + Math.random(); runner = lockErr + 2.5 + Math.random() * 3;
    }
    const p = lockIdx != null ? pos[lockIdx] : null;
    const locked = p && t - slotStart >= 3 && p.el > 10;
    const sq = live ? (live.sq ?? 1) : Math.random() > 0.12 ? 1 : +(0.86 + Math.random() * 0.12).toFixed(2);
    const newEvents = [];
    let cell = null;
    if (p && t - slotStart >= 1) {
      cell = cellFor(p.az, p.el);
      if (cell != null) {
        const was = trail.get(cell);
        const snr = Math.max(env.get(cell) ?? 1, 0.9);
        if (!was || t - was.t > 30) { const [a, e] = cellAzEl(cell); newEvents.push([+t.toFixed(2), cell, snr, +a.toFixed(2), +e.toFixed(2)]); eventsTotal++; if (!env.has(cell)) { env.set(cell, snr); observed++; } }
        trail.set(cell, { t, snr });
      }
    }
    const cells = [];
    for (const [idx, w] of trail) {
      const tr = Math.exp(-(t - w.t) / 6);
      if (tr < 0.03) { trail.delete(idx); continue; }
      const [a, e] = cellAzEl(idx);
      cells.push([idx, w.snr, 0, +tr.toFixed(3), +a.toFixed(2), +e.toFixed(2)]);
    }
    // clear weather in the demo: signal dips stay far below the rain thresholds
    const fade = +(Math.max(0, 1 - sq) * 0.08).toFixed(3), nf = p ? +(fade * Math.sin(Math.max(p.el, 1) * D2R)).toFixed(3) : 0;
    fades.push([t, nf]); while (fades.length && fades[0][0] < t - 600) fades.shift();
    const f = {
      type: "frame", t: +t.toFixed(2),
      dish: { az: 4.6, el: 76.8, tilt: 13.2, attitude_unc: 0.61, attitude_state: "FILTER_CONVERGED", desired_az: 4.4, desired_el: 76.5,
        gps_sats: 13, gps_valid: true, signal_quality: sq, snr_above_floor: true, obstructed_frac: 0.041, disablement: "OKAY",
        quaternion: { qScalar: 0.6181, qX: -0.0742, qY: 0.0951, qZ: 0.7768 }, uptime_s: String(Math.round(uptime0 + t - t0)),
        software: live ? "live demo" : "demo", q_bore_az: 4.6, q_bore_el: 76.8 },
      lock: locked ? { norad_id: E.ids[p.i], name: E.names[p.i], az: +p.az.toFixed(2), el: +p.el.toFixed(2), range_km: +p.rng.toFixed(1),
        alt_km: +(Math.hypot(p.x, p.y, p.z) - 6378.137).toFixed(1), err_deg: +lockErr.toFixed(2), runner_up_deg: +runner.toFixed(2),
        cells: Math.round(t - lockStart), since: +lockStart.toFixed(2), last_cell_age_s: +(Math.random() * 0.9).toFixed(1) } : null,
      beam: p && t - slotStart >= 1 ? { az: +p.az.toFixed(2), el: +p.el.toFixed(2) } : null,
      cells, new_events: newEvents,
      storm: { sample: locked ? { t: +t.toFixed(2), az: +p.az.toFixed(2), el: +p.el.toFixed(2), sq, cell, fade, norm_fade_raw: nf, norm_fade: 0, baseline: 0.998, src: "clear" } : null,
        max_fade: +Math.max(0, ...fades.map((x) => x[1])).toFixed(3),
        baseline: { mode: "learned", created_at: null, global: 0.998, clear_samples: 1500 + frames, obstructed_skips: 84, samples: 1800 } },
      handoffs: handoffs.slice(), sats_t: satsT, frame_tf: "demo",
      map: { frame: "FRAME_UT", observed, events_total: 48210 + eventsTotal },
    };
    if (frames++ % 2 === 0 || !satsCache) {
      satsCache = pos.filter((q) => q.el >= 10).map(satRow);
      satsT = f.t; f.sats_t = satsT; f.sats = satsCache;
      if (EO) {                          // the stations, Hubble, Kuiper and OneWeb over the demo park
        const g = gmst(t), cg = Math.cos(g), sg = Math.sin(g);
        f.others = [];
        for (let i = 0; i < EO.ids.length; i++) {
          const q = posOf(i, t, cg, sg, EO);
          if (q.el >= 10) f.others.push({ norad_id: EO.ids[i], name: EO.names[i], az: +q.az.toFixed(2), el: +q.el.toFixed(2), range_km: +q.rng.toFixed(1),
            alt_km: +(Math.hypot(q.x, q.y, q.z) - 6378.137).toFixed(1), group: EO.group[i], label: EO.label[i] });
        }
      }
    }
    if (live) f.planes_rx = { state: "none", demo: true };   // made-up flights would look real over a real dish's area
    else { f.planes = demoPlanes(t); f.planes_rx = { state: "ok", count: f.planes.length, heard: f.planes.length + 3, demo: true }; }
    return f;
  }

  // ---------------------------------------------------------------- airplanes (what a USB ADS-B receiver would hear)
  // Made-up flights on straight lines through a 360 km box around the park; same fields as backend/planes.py.
  const DEMO_PLANES = [   // hex, callsign, kind, category, feet, knots, track, along-track start km, cross-track km, source
    ["a4c21e", "DAL1342", "plane", "A3", 36000, 470, 45, -60, 12], ["a7f3b0", "SWA2207", "plane", "A3", 33000, 440, 220, 30, -25],
    ["a1d9e4", "AAL918", "plane", "A4", 39000, 480, 300, -120, 40], ["a52c77", "JBU611", "plane", "A3", 35000, 455, 160, 90, 8],
    ["aa31f0", "UPS2915", "plane", "A5", 31000, 430, 10, -150, -55], ["a6b812", "N512SP", "plane", "A1", 6500, 140, 80, -20, 6],
    ["a2e7c3", "N88KA", "plane", "A1", 4500, 120, 250, 15, -14], ["a9c0d5", "FDX1408", "plane", "A5", 37000, 470, 120, 140, 70],
    ["ae1f3c", "RCH871", "mil", "A5", 28000, 410, 200, -80, 30], ["ae4b21", "PAT12", "mil", "A7", 1800, 110, 330, 5, 9],
    ["~1c4f9a", "", "anon", "A1", 3500, 115, 15, -10, -7, "tisb"], ["a3f7e1", "", "anon", "A2", 41000, 430, 95, 60, -35],
    ["a0b4a9", "N911LF", "plane", "A7", 1200, 120, 140, -4, 3], ["ab17c2", "UAL1729", "plane", "A3", 34000, 460, 340, 110, -80],
    ["a8e2f6", "NKS402", "plane", "A3", 32000, 450, 70, -170, 95], ["a33d19", "SKW5530", "plane", "A2", 26000, 400, 250, 45, 50],
  ];
  function planeAt(P, t) {
    const [, , , , ft, kt, trk, s0, c] = P, a = trk * Math.PI / 180;
    const s = ((s0 + 180 + kt * 0.514444 * t / 1000) % 360 + 360) % 360 - 180;
    const e = s * Math.sin(a) + c * Math.cos(a), n = s * Math.cos(a) - c * Math.sin(a), d = Math.hypot(e, n);
    const u = ft * 0.0003048 - d * d / (2 * 6371);
    return { s, az: (Math.atan2(e, n) * 180 / Math.PI + 360) % 360, el: Math.atan2(u, d) * 180 / Math.PI, km: Math.hypot(d, u) };
  }
  function demoPlanes(t) {
    const out = [];
    for (const P of DEMO_PLANES) {
      const q = planeAt(P, t), q2 = planeAt(P, t + 15);
      if (q.el < -0.5 || Math.abs(q.s) > 172) continue;
      out.push([P[0], P[1], +q.az.toFixed(2), +q.el.toFixed(2), +q2.az.toFixed(2), +q2.el.toFixed(2), +q.km.toFixed(1), P[4], P[5], P[2], P[3], P[9] || "adsb", "", P[6], 0]);
    }
    return out.sort((a, b) => a[6] - b[6]);
  }

  // ---------------------------------------------------------------- server answers
  const now = () => Date.now() / 1000;
  const shift = () => now() - data.made_at;                       // exact: history, the dish's day, alerts
  const dayShift = () => Math.round(shift() / 86400) * 86400;      // whole days: anything tied to the Sun
  const day = (s, k) => { const d = new Date(`${s}T12:00:00`); d.setDate(d.getDate() + k); return d.toISOString().slice(0, 10); };
  function answer(url, opt) {
    const p = url.pathname, method = (opt?.method || "GET").toUpperCase(), x = shift(), dx = dayShift(), dk = Math.round(dx / 86400);
    switch (p) {
      case "/api/meta": return data.meta;
      case "/api/skymap": return { t: now(), cells: [...env].map(([i, v]) => { const [a, e] = cellAzEl(i); return [i, base.get(i) ?? v, v, +a.toFixed(2), +e.toFixed(2)]; }) };
      case "/api/history": {
        const h = data.history, cut = now() - Math.min(360, +(url.searchParams.get("minutes") || 120)) * 60;
        const mv = (rows) => rows.map((r) => [r[0] + x, ...r.slice(1)]).filter((r) => r[0] >= cut);
        return { ...h, from: cut, to: now(), ticks: mv(h.ticks), events: mv(h.events), handoffs: mv(h.handoffs) };
      }
      case "/api/fingerprint": {
        const f = data.fingerprint;
        return { ...f, from: f.from + x, to: f.to + x, first_tick: f.first_tick && f.first_tick + x, beams: f.beams.map((b) => [b[0] + x, b[1], b[2], b[3]]) };
      }
      case "/api/skyline": {
        const s = data.skyline;
        return { ...s, summary: { ...s.summary, t: s.summary.t + x, date: day(s.summary.date, dk) },
          history: s.history.map((r) => ({ ...r, date: day(r.date, dk) })), week: s.week && { ...s.week, since: day(s.week.since, dk) } };
      }
      case "/api/tonight": {
        const t = data.tonight, n = now(), mv = (e) => ({ ...e, start: e.start + dx, end: e.end + dx, max_t: e.max_t + dx });
        const tw = Object.fromEntries(Object.entries(t.twilight).map(([k, v]) => [k, v.map((s) => s + dx)]));
        return { ...t, computed_at: t.computed_at + dx, from: t.from + dx, twilight: tw, now: n,
          events: t.events.map(mv).filter((e) => e.end >= n), faint: t.faint.map(mv).filter((e) => e.end >= n) };
      }
      case "/api/sky_at": return skyAt(Math.min(Math.max(+url.searchParams.get("t") || 0, now()), now() + 12 * 3600));
      case "/api/alerts": data.alerts.prefs.bright ??= true; return { ...data.alerts, log: data.alerts.log.map((r) => ({ ...r, t: r.t + x })).concat(localLog).sort((a, b) => b.t - a.t).slice(0, 30) };   // newest first, like the server
      case "/api/alerts/prefs":
        if (method === "POST") Object.assign(data.alerts.prefs, JSON.parse(opt.body || "{}"));
        return { prefs: data.alerts.prefs };
      case "/api/alerts/test": {
        const row = { t: Math.round(now()), kind: "test", title: "Sky Dome test", pushed: true,
          body: "This is the demo. With your own dish server, this arrives on your iPhone as a notification." };
        localLog.push(row);
        return { row };
      }
      case "/api/constellation": return data.constellation;
      case "/api/others": {
        const o = data.others || { passes: [] }, mv = (q) => ({ ...q, start: q.start + dx, end: q.end + dx, max_t: q.max_t + dx });
        return { ...o, elements: undefined, passes: o.passes.map(mv).filter((q) => q.end >= now()) };
      }
      case "/api/others/elements": return data.others?.elements || null;
      case "/api/fleet": {
        const f = data.fleet, mvp = (np) => np && { ...np, start: np.start + x, end: np.end + x, max_t: np.max_t + x };
        return { ...f, counts: { ...f.counts, computed_at: f.counts.computed_at + x },
          watch: f.watch.map((w) => { const np = mvp(w.next_pass); return { ...w, next_pass: np && np.end > now() ? np : null }; }),
          came_down: f.came_down.map((c) => ({ ...c, date: day(c.date, dk) })) };
      }
      case "/api/health": return { dish_reachable: true, last_frame_age_s: 0.4, frames, last_error: null, satellites_overhead: satsCache?.length || 0,
        tle_age_h: 2.0, frame_calibration: { loaded: true, transform: "demo", median_err_deg: 0.9, passed: true }, demo: true };
      case "/api/calibrate": return { ok: true, baseline: { mode: "manual", global: 0.998 } };
      case "/api/frame": return { ok: true, transform: "demo", saved: false };
      case "/api/map/reset": return { ok: true, snapshot: null, observed_before: observed };
      default: return p.startsWith("/api/sat/") ? story(+p.slice(9)) : null;
    }
  }
  // A satellite's life story from the demo's copy of the constellation (the Mac works out more).
  function story(id) {
    const C = data.constellation, i = C.ids.indexOf(id);
    if (i < 0) return null;
    const L = C.launches[C.launch[i]] || [], a = C.alt[i] + 6378.137, per = 2 * Math.PI * Math.sqrt(a ** 3 / 398600.4418);
    const age = L[1] ? Math.round((Date.now() - new Date(`${L[1]}T12:00:00`)) / 864e5) : null, revs = age ? Math.round(age * 86400 / per) : 0;
    const w = data.fleet.watch.find((q) => q.norad_id === id);
    const passes = [];                       // next time it's 10° up over the demo park
    for (let t = now(), up = null; t < now() + 86400 && passes.length < 1; t += 30) {
      const p = posOf(i, t, Math.cos(gmst(t)), Math.sin(gmst(t)));
      if (p.el >= 10 && !up) up = { start: t, max_el: p.el, from: compassOf(p.az), max_az: p.az };
      else if (p.el >= 10) { if (p.el > up.max_el) up.max_el = p.el; }
      else if (up) { passes.push({ ...up, end: t, to: compassOf(p.az), eye: false }); up = null; }
    }
    return { norad_id: id, name: C.names[i], launched: L[1] || null, launch_estimated: !!L[2], age_days: age,
      launch_in_orbit: C.launch.filter((q) => q === C.launch[i]).length, launch_total: null,
      alt_km: C.alt[i], inc: C.inc[i], period_min: +(per / 60).toFixed(1), speed_kms: +Math.sqrt(398600.4418 / a).toFixed(2),
      shell: C.shells.find((q) => q.id === C.shell[i]) || null, stage: C.stages[C.stage[i]], direct_to_cell: !!C.dtc[i],
      rate_km_day: w ? w.rate_km_day : 0, rate_from: w ? w.rate_from : "drag", days_left: w ? w.days_left : null,
      revs, distance_km: Math.round(revs * 2 * Math.PI * a), history: [], next_passes: passes };
  }
  const compassOf = (az) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(((az % 360) + 360) % 360 / 45) % 8];
  let base = new Map();
  const ready = realFetch(new URL("demo/data.json", location.href)).then((r) => r.json()).then((d) => {
    data = d; E = E1 = d.constellation; EO = d.others?.elements;
    [obs, enuM] = observer(d.meta.lat, d.meta.lon, 0.3);
    geo = d.meta.geo_arc.map(([a, e]) => enuOf(a, e));
    env = new Map(d.skymap.cells.map((c) => [c[0], c[2]]));
    base = new Map(d.skymap.cells.map((c) => [c[0], c[1]]));
    observed = env.size;
    indexIds();
  }).then(() => LIVE_URL && !EMBED && !Q.has("madeup") ? startLive() : null);

  // ---------------------------------------------------------------- the live demo (the developer's dish, via the relay)
  function indexIds() { idIndex = new Map(E.ids.map((id, i) => [id, i])); }
  const nameOf = (id) => { const i = idIndex.get(id); return i != null ? E.names[i] : `STARLINK ${id}`; };
  const liveFresh = (t) => live.online && t - live.got + (live.age_s || 0) < 75;
  async function relay(path, ms) {
    const c = new AbortController(), tm = setTimeout(() => c.abort(), ms);
    try { const r = await realFetch(LIVE_URL + path, { signal: c.signal, cache: "no-store" }); return r.ok ? await r.json() : null; }
    catch { return null; } finally { clearTimeout(tm); }
  }
  function geoArc() {                         // the geostationary belt as seen from the live area
    const out = [], g = 42164.0, lon0 = data.meta.lon;
    for (let dl = -80; dl <= 80; dl += 2) {
      const l = (lon0 + dl) * D2R, x = g * Math.cos(l), y = g * Math.sin(l);
      const dx = x - obs[0], dy = y - obs[1], dz = -obs[2];
      const ee = enuM[0][0] * dx + enuM[0][1] * dy, nn = enuM[1][0] * dx + enuM[1][1] * dy + enuM[1][2] * dz, uu = enuM[2][0] * dx + enuM[2][1] * dy + enuM[2][2] * dz;
      const el = Math.asin(uu / Math.hypot(ee, nn, uu)) * R2D;
      if (el > 0) out.push([+(((Math.atan2(ee, nn) * R2D) + 360) % 360).toFixed(2), +el.toFixed(2)]);
    }
    return out;
  }
  async function startLive() {
    const l = await relay("/v1/live", 4000);
    if (!l || l.none || !l.area || !(l.age_s < 75) || !l.online) return;
    const el = await relay("/v1/elements", 9000);           // fresh public orbits; the bundled ones age
    if (el?.ids?.length && el.t0) { data.constellation = el; E = E1 = el; indexIds(); }
    live = { ...l, got: Date.now() / 1000 };
    data.meta = { ...data.meta, lat: l.area.lat, lon: l.area.lon, live: true };
    [obs, enuM] = observer(l.area.lat, l.area.lon, 0);
    data.meta.geo_arc = geoArc();
    geo = data.meta.geo_arc.map(([a, e]) => enuOf(a, e));
    satsCache = null;
    window.__skyLive = true;
    document.documentElement.classList.add("live-demo");
    setInterval(async () => { if (window.__skyPaused) return; const n = await relay("/v1/live", 4000); if (n && !n.none && n.area) live = { ...n, got: Date.now() / 1000, staleSince: live.staleSince }; }, 10000);
  }
  window.fetch = async (input, opt) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (!url.pathname.startsWith("/api/")) return realFetch(input, opt);
    await ready;
    const body = answer(url, opt);
    return new Response(JSON.stringify(body ?? { detail: "Not Found" }), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
  };

  // The live stream: one frame a second, like the server's.
  class DemoSocket {
    constructor() {
      this.readyState = 0;
      setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 0);   // "connected" at once: loading the live feed isn't "offline"
      ready.then(() => {
        // nothing is worked out while the page is hidden or scrolled away (app.js says so); it catches up on return
        const tick = () => this.readyState === 1 && !document.hidden && !window.__skyPaused && this.onmessage?.({ data: JSON.stringify(frame()) });
        tick();
        this.timer = setInterval(tick, 1000);
        document.addEventListener("visibilitychange", tick);
        addEventListener("skydome:resume", tick);
      });
    }
    send() {}
    close() { clearInterval(this.timer); this.readyState = 3; this.onclose?.({}); }
    addEventListener(type, fn) { this[`on${type}`] = fn; }
  }
  DemoSocket.OPEN = 1;
  window.WebSocket = DemoSocket;
}
