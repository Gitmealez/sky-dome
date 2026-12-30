// Earth view: zoom out from the dish to the whole planet, with every Starlink moving live.
//   Shells       crowds of satellites at one height and tilt; tap one to light up its orbital plane
//   Life stage   new and climbing, working, being lowered, coming down
//   Launch year  oldest to newest
// Tap a satellite for its life story. It has its own scene and camera, so the dome's per-frame
// visibility pass, fog and camera limits never touch it. Your position stays inside this page: the Mac
// only sends public orbits, and the map is a file in this folder (vendor/, Natural Earth via world-atlas).
import { Fleet, gmst, sunECI, latLonOf, RE, D2R, R2D } from "./orbit.js";

const STAGE_NAME = { working: "Working", climbing: "New, climbing", retiring: "Being lowered", coming_down: "Coming down", off_shell: "Between shells" };
const STAGE_COL = { working: "#b9c0c6", climbing: "#6ec1ff", retiring: "#ffc94d", coming_down: "#ff4d6a", off_shell: "#7d858c" };
const SHELL_COL = ["#8fa8ff", "#c79bff", "#ff7ccc", "#5aa9e6", "#ffd36e", "#4fc3b0", "#ff7a5c", "#c6d65a"];
const AGE_STOPS = ["#5b3cc4", "#b04bd6", "#ff6f91", "#ffb36b", "#fff2a0"];
const AU = 149597871, MOON = 384400;

export function initGlobe(K) {
  const { THREE, OrbitControls, renderer, canvas, S, $, esc, compass, now, onClose } = K;
  const G = { on: false, E: null, fleet: null, loading: false, mode: "shell", t: 0, speed: 1, sel: null, mates: new Set(),
    filter: null, story: null, storyFor: null, anim: null, loadedAt: 0, track: [], trackAt: 0, places: "", lockIdx: null };
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(38, innerWidth / innerHeight, 0.01, 300);
  const ctl = new OrbitControls(cam, canvas);
  Object.assign(ctl, { enabled: false, enablePan: false, enableDamping: true, dampingFactor: 0.08, minDistance: 1.18, maxDistance: 16, rotateSpeed: 0.45, zoomSpeed: 0.8 });
  const V = new THREE.Vector3(), V2 = new THREE.Vector3(), C = new THREE.Color();
  const LIVE = new THREE.Color("#3dff7c"), PICK = new THREE.Color("#f0bd94");      // the satellite your dish is on; the one you tapped
  
  // ------------------------------------------------------------- Earth: a painted map on a sphere
  const W = 2048, H = 1024;
  const tc = document.createElement("canvas"); tc.width = W; tc.height = H;
  const tx = tc.getContext("2d");
  tx.fillStyle = "#0c0e10"; tx.fillRect(0, 0, W, H);
  tx.strokeStyle = "rgba(166,172,178,0.10)"; tx.lineWidth = 1;
  for (let lon = -180; lon <= 180; lon += 30) { tx.beginPath(); tx.moveTo((lon + 180) / 360 * W, 0); tx.lineTo((lon + 180) / 360 * W, H); tx.stroke(); }
  for (let lat = -60; lat <= 60; lat += 30) { tx.beginPath(); tx.moveTo(0, (90 - lat) / 180 * H); tx.lineTo(W, (90 - lat) / 180 * H); tx.stroke(); }
  const earthTex = new THREE.CanvasTexture(tc);
  earthTex.anisotropy = 4;
  const earthMat = new THREE.ShaderMaterial({
    uniforms: { map: { value: earthTex }, sun: { value: new THREE.Vector3(1, 0, 0) } },
    vertexShader: "varying vec2 vUv; varying vec3 vN; void main(){ vUv = uv; vN = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `uniform sampler2D map; uniform vec3 sun; varying vec2 vUv; varying vec3 vN;
      void main(){ vec3 c = texture2D(map, vUv).rgb; float d = dot(normalize(vN), sun);
        float day = smoothstep(-0.10, 0.20, d);
        gl_FragColor = vec4(c * (0.45 + 0.85 * day) + vec3(0.03, 0.031, 0.033) * day, 1.0); }`,
  });
  const earth = new THREE.Mesh(new THREE.SphereGeometry(1, 128, 64), earthMat);
  scene.add(earth);
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(1.035, 96, 48), new THREE.ShaderMaterial({
    side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: "varying vec3 vN; void main(){ vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: "varying vec3 vN; void main(){ float k = clamp(-vN.z / 0.26, 0.0, 1.0); gl_FragColor = vec4(0.88, 0.58, 0.35, 1.0) * pow(k, 1.6) * 0.55; }",
  })));
  { // stars
    const n = 1800, p = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { V.randomDirection().multiplyScalar(80); p.set([V.x, V.y, V.z], i * 3); }
    const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.BufferAttribute(p, 3));
    scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0x8d949b, size: 1.1, sizeAttenuation: false })));
  }

  // countries: paint the map, and keep the outlines for "over Portugal" lookups
  const countries = [];
  function decodeArcs(topo) {
    const [sx, sy] = topo.transform.scale, [tx0, ty0] = topo.transform.translate;
    return topo.arcs.map((arc) => { let x = 0, y = 0; return arc.map(([dx, dy]) => { x += dx; y += dy; return [x * sx + tx0, y * sy + ty0]; }); });
  }
  function ringPts(arcs, idx) {
    const pts = [];
    for (const i of idx) { const a = i < 0 ? arcs[~i].slice().reverse() : arcs[i]; for (let k = pts.length ? 1 : 0; k < a.length; k++) pts.push(a[k]); }
    return pts;
  }
  function unwrap(pts) {          // continuous longitudes; a ring around a pole (Antarctica) closes along the pole
    const out = []; let prev = null, shift = 0;
    for (const [lo, la] of pts) {
      if (prev != null) { const d = lo - prev; if (d > 180) shift -= 360; else if (d < -180) shift += 360; }
      prev = lo; out.push([lo + shift, la]);
    }
    if (Math.abs(out[out.length - 1][0] - out[0][0]) > 180) {
      const pole = out.reduce((s, p) => s + p[1], 0) < 0 ? -90 : 90;
      out.push([out[out.length - 1][0], pole], [out[0][0], pole]);
    }
    return out;
  }
  function niceName(n) {
    const s = n.replace(/\bRep\./, "Republic").replace(/\bDem\./, "Democratic").replace(/\bIs\./, "Islands").replace(/\bEq\./, "Equatorial")
      .replace(/\bHerz\./, "Herzegovina").replace(/^S\. /, "South ").replace(/^N\. /, "Northern ").replace(/^W\. /, "Western ").replace(/^Fr\. S\. Antarctic Lands$/, "the French Southern Lands")
      .replace(/^United States of America$/, "United States").replace(/^Democratic Republic Congo$/, "DR Congo");
    return /^(United States|United Kingdom|Netherlands|Philippines|Bahamas|Central African Republic|Dominican Republic|Solomon Islands|Falkland Islands|Czech Republic|United Arab Emirates|Gambia)$/.test(s) ? `the ${s}` : s;
  }
  function paintMap(topo) {
    const arcs = decodeArcs(topo), X = (lo) => (lo + 180) / 360 * W, Y = (la) => (90 - la) / 180 * H;
    tx.fillStyle = "#2a2f34"; tx.strokeStyle = "rgba(190,196,202,0.42)"; tx.lineWidth = 1.1; tx.lineJoin = "round";
    for (const geo of topo.objects.countries.geometries) {
      const polys = geo.type === "Polygon" ? [geo.arcs] : geo.type === "MultiPolygon" ? geo.arcs : [];
      const rings = polys.flatMap((poly) => poly.map((r) => ringPts(arcs, r)));
      if (!rings.length) continue;
      for (const off of [-360, 0, 360]) {
        tx.beginPath();
        for (const r of rings) { unwrap(r).forEach(([lo, la], k) => (k ? tx.lineTo(X(lo + off), Y(la)) : tx.moveTo(X(lo + off), Y(la)))); tx.closePath(); }
        tx.fill("evenodd"); tx.stroke();
      }
      const all = rings.flat(), lons = all.map((p) => p[0]), lats = all.map((p) => p[1]);
      countries.push({ name: niceName(geo.properties?.name || ""), rings, box: [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)] });
    }
    earthTex.needsUpdate = true;
  }
  function countryAt(lat, lon) {
    for (const c of countries) {
      const b = c.box;
      if (lat < b[1] || lat > b[3] || lon < b[0] || lon > b[2]) continue;
      let inside = false;
      for (const r of c.rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const [xi, yi] = r[i], [xj, yj] = r[j];
        if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
      }
      if (inside) return c.name;
    }
    return null;
  }
  function placeAt(lat, lon) {
    const c = countryAt(lat, lon);
    if (c) return c;
    if (lat < -58) return "the Southern Ocean";
    if (lat > 66) return "the Arctic Ocean";
    if (lat > 30 && lat < 46 && lon > -6 && lon < 36) return "the Mediterranean";
    if (lon >= 20 && lon < 120 && lat < 25 && !(lon > 100 && lat > -10)) return "the Indian Ocean";
    if ((lon >= -70 && lon < 20) || (lon >= -98 && lon < -70 && lat > 8 && !(lat < 15 && lon < -85))) return "the Atlantic";
    return "the Pacific";
  }
  fetch(new URL("vendor/countries-110m.json", location.href)).then((r) => r.json()).then(paintMap).catch((e) => console.warn("map", e));

  // ------------------------------------------------------------- satellites, you, lines
  const dotTex = (() => {
    const c = document.createElement("canvas"); c.width = c.height = 32;
    const x = c.getContext("2d"); x.fillStyle = "#fff"; x.beginPath(); x.arc(16, 16, 13, 0, Math.PI * 2); x.fill();
    return new THREE.CanvasTexture(c);
  })();
  let pts = null, pos = null, col = null;
  const hi = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, vertexColors: true, map: dotTex, alphaTest: 0.35, transparent: true, depthWrite: false }));
  hi.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(6), 3));
  hi.geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(6), 3));
  hi.renderOrder = 3; scene.add(hi);
  // the satellites of one launch, when a lesson or the legend picks it: bigger copper dots
  const LP_MAX = 200;
  const lp = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 5, sizeAttenuation: false, color: 0xf0bd94, map: dotTex, alphaTest: 0.35, transparent: true, depthWrite: false }));
  lp.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(LP_MAX * 3), 3).setUsage(THREE.DynamicDrawUsage));
  lp.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.5);
  lp.renderOrder = 2; lp.visible = false; scene.add(lp);
  const line = (n, color, opacity) => {
    const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    const l = new THREE.Line(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false }));
    l.visible = false; scene.add(l); return l;
  };
  const ringLine = line(129, 0xc9ced2, 0.55), trackLine = line(97, 0xf0bd94, 0.9), beam = line(2, 0x3dff7c, 0.95), skyRing = line(129, 0xe0935a, 0.75);
  const you = new THREE.Vector3();
  function setLine(l, arr) {
    const a = l.geometry.attributes.position;
    arr.forEach((p, k) => a.setXYZ(k, p[0], p[1], p[2]));
    l.geometry.setDrawRange(0, arr.length); a.needsUpdate = true; l.geometry.computeBoundingSphere(); l.visible = true;
  }
  function placeYou() {                 // your spot, and the circle of sky the dome shows (satellites ≥ min_el)
    const m = S.meta;
    if (!m || m.lat == null) return;
    const la = m.lat * D2R, lo = m.lon * D2R;
    you.set(Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo));
    const el = (m.min_el ?? 10) * D2R, h = 480, lam = Math.acos(RE * Math.cos(el) / (RE + h)) - el;
    const east = new THREE.Vector3(0, 1, 0).cross(you).normalize(), north = you.clone().cross(east).normalize(), out = [];
    for (let k = 0; k <= 128; k++) {
      const th = (k / 128) * 2 * Math.PI;
      V.copy(you).multiplyScalar(Math.cos(lam)).addScaledVector(north, Math.sin(lam) * Math.cos(th)).addScaledVector(east, Math.sin(lam) * Math.sin(th)).multiplyScalar(1.003);
      out.push([V.x, V.y, V.z]);
    }
    setLine(skyRing, out);
  }

  // ------------------------------------------------------------- data
  async function load() {
    if (G.loading || (G.fleet && Date.now() - G.loadedAt < 3 * 3600e3)) return;
    G.loading = true; note("Loading every Starlink…");
    try {
      for (let tries = 0; tries < 20; tries++) {
        const r = await fetch("/api/constellation", { cache: "no-store" });
        if (r.status === 202) { await new Promise((ok) => setTimeout(ok, 3000)); continue; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        setFleet(await r.json());
        return;
      }
      throw new Error("still computing");
    } catch (e) { note(`Couldn't load the satellites (${esc(e.message)}).`); }
    finally { G.loading = false; }
  }
  function setFleet(E) {
    G.E = E; G.fleet = new Fleet(E); G.loadedAt = Date.now();
    G.idPos = new Map(E.ids.map((id, i) => [id, i]));
    G.year = E.launch.map((li) => { const d = E.launches[li]?.[1]; return d ? +d.slice(0, 4) + (+d.slice(5, 7) - 1) / 12 : NaN; });
    if (pts) { scene.remove(pts); pts.geometry.dispose(); }
    pos = new Float32Array(E.ids.length * 3); col = new Float32Array(E.ids.length * 3);
    G.buf = { pos, col };                 // debug handle
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("color", new THREE.BufferAttribute(col, 3));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.5);
    pts = new THREE.Points(g, new THREE.PointsMaterial({ size: 1.25, sizeAttenuation: false, vertexColors: true, map: dotTex, alphaTest: 0.35, transparent: true, depthWrite: false }));
    pts.renderOrder = 2; scene.add(pts);
    sizePoints(); recolor(); renderUI();
  }
  function sizePoints() { if (pts) pts.material.size = innerWidth <= 700 ? 2.3 : 2.1; hi.material.size = 9; }   // CSS pixels (three scales by the pixel ratio)

  // ------------------------------------------------------------- colours and legend
  const shellName = (s) => `${Math.round(s.inc)}° · ${s.alt_km} km`;
  function groupOf(i) {
    const E = G.E;
    if (G.mode === "shell") return E.shell[i] >= 0 ? `s${E.shell[i]}` : "none";
    if (G.mode === "stage") return E.stages[E.stage[i]];
    return Number.isFinite(G.year[i]) ? String(Math.floor(G.year[i])) : "?";
  }
  function colorOf(i) {
    const E = G.E;
    if (G.mode === "shell") return E.shell[i] >= 0 ? C.set(SHELL_COL[E.shell[i] % SHELL_COL.length]) : C.set("#6d747a");
    if (G.mode === "stage") return C.set(STAGE_COL[E.stages[E.stage[i]]] || "#888");
    const y = G.year[i];
    if (!Number.isFinite(y)) return C.set("#666");
    const f = Math.min(0.999, Math.max(0, (y - 2019) / (new Date().getFullYear() + 1 - 2019))) * (AGE_STOPS.length - 1), k = Math.floor(f);
    return C.set(AGE_STOPS[k]).lerp(new THREE.Color(AGE_STOPS[k + 1]), f - k);
  }
  const passes = (i) => !G.filter || (G.filter.startsWith("L:") ? G.E.launches[G.E.launch[i]]?.[0] === G.filter.slice(2) : groupOf(i) === G.filter);
  function recolor() {
    if (!G.E) return;
    for (let i = 0; i < G.E.ids.length; i++) {
      colorOf(i);
      if (!passes(i)) C.multiplyScalar(0.07);
      else if (G.filter?.startsWith("L:")) C.set("#f0bd94");
      else if (G.sel != null && i !== G.sel && !G.mates.has(i)) C.multiplyScalar(0.3);
      else if (G.mates.has(i)) C.lerp(new THREE.Color(1, 1, 1), 0.35);
      col[3 * i] = C.r; col[3 * i + 1] = C.g; col[3 * i + 2] = C.b;
    }
    pts.geometry.attributes.color.needsUpdate = true;
  }
  function legendRows() {
    const E = G.E, n = new Map();
    for (let i = 0; i < E.ids.length; i++) { const k = groupOf(i); n.set(k, (n.get(k) || 0) + 1); }
    if (G.mode === "shell") return [...E.shells.map((s) => [`s${s.id}`, SHELL_COL[s.id % SHELL_COL.length], shellName(s) + (s.direct_to_cell ? " · Direct to Cell" : ""), n.get(`s${s.id}`) || 0]),
      ["none", "#6d747a", "Not in a shell (moving, new or retiring)", n.get("none") || 0]];
    if (G.mode === "stage") return E.stages.map((s) => [s, STAGE_COL[s], STAGE_NAME[s] || s, n.get(s) || 0]);
    return [...n.keys()].filter((k) => k !== "?").sort().map((y) => [y, colorOf(G.year.findIndex((v) => Math.floor(v) === +y)).getStyle(), y, n.get(y)]);
  }
  const NOTES = {
    shell: "A shell is a crowd flying at one height and tilt. A 53° tilt swings each orbit between 53° north and 53° south, so it spends most of its time over the busy middle of the world; the 97° shell crosses near both poles. Direct to Cell shells fly lower to reach ordinary phones. Tap a satellite to light up its orbital plane.",
    stage: "New satellites are dropped off low and climb to their shell for weeks. Old ones are lowered on purpose and burn up in the atmosphere after about five years. Stages come from launch age and height; the Mac's daily height log makes them sharper day by day.",
    age: "Coloured by launch year, oldest purple, newest yellow. A Starlink is built to fly about five years, so the fleet keeps replacing itself.",
  };
  function renderUI() {
    const E = G.E;
    $("gu-count").textContent = E ? `${E.ids.length.toLocaleString()} Starlinks in orbit` : "";
    document.querySelectorAll("#gu-modes [data-mode]").forEach((b) => b.classList.toggle("on", b.dataset.mode === G.mode));
    document.querySelectorAll("#gu-speed [data-s]").forEach((b) => b.classList.toggle("on", +b.dataset.s === G.speed));
    if (!E) return;
    const lf = G.filter?.startsWith("L:") ? G.filter.slice(2) : null;
    const lfRow = lf ? (() => {
      const li = E.launches.findIndex((l) => l[0] === lf), n = E.launch.filter((x) => x === li).length, d = E.launches[li]?.[1];
      return `<button class="gl-row on" data-g="${esc(G.filter)}"><i style="background:#f0bd94"></i><span>Launch ${esc(lf)}${d ? `, ${new Date(`${d}T12:00:00`).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}` : ""}</span><b>${n} ✕</b></button>`;
    })() : "";
    $("gu-legend").innerHTML = lfRow + othersRows() + legendRows().map(([k, c, label, count]) =>
      `<button class="gl-row ${G.filter === k ? "on" : ""} ${G.filter && G.filter !== k ? "off" : ""}" data-g="${esc(k)}"><i style="background:${c}"></i><span>${esc(label)}</span><b>${count.toLocaleString()}</b></button>`).join("");
    const days = E.counts?.trend_days;
    $("gu-note").textContent = NOTES[G.mode] + (G.mode === "stage" && !days ? " (The log started today.)" : "");
    $("gu-others").classList.toggle("on", !!G.others.on);
    $("gu-legend").querySelectorAll("[data-g]").forEach((b) => b.addEventListener("click", () => { G.filter = G.filter === b.dataset.g ? null : b.dataset.g; recolor(); renderUI(); }));
  }
  function note(html) { $("gu-legend").innerHTML = `<p class="dim">${html}</p>`; }
  document.querySelectorAll("#gu-modes [data-mode]").forEach((b) => b.addEventListener("click", () => { G.mode = b.dataset.mode; G.filter = null; recolor(); renderUI(); }));
  document.querySelectorAll("#gu-speed [data-s]").forEach((b) => b.addEventListener("click", () => { G.speed = +b.dataset.s; if (G.speed === 1) G.t = now(); renderUI(); }));
  $("gu-close").addEventListener("click", () => onClose());

  // ------------------------------------------------------------- beyond Starlink: Kuiper, OneWeb, stations
  G.others = { on: false, E: null, fleet: null, pts: null, pos: null };
  const O_COL = { kuiper: "#ff9f43", oneweb: "#ff6fa0", stations: "#ffffff", hubble: "#d9ccff" };
  const O_NAME = { kuiper: "Amazon Kuiper", oneweb: "OneWeb", stations: "ISS and Tiangong", hubble: "Hubble" };
  async function toggleOthers() {
    const o = G.others;
    o.on = !o.on;
    if (o.on && !o.E) {
      try {
        const r = await fetch("/api/others/elements");
        if (!r.ok || r.status === 202) throw new Error(`HTTP ${r.status}`);
        o.E = await r.json(); o.fleet = new Fleet(o.E);
        o.pos = new Float32Array(o.E.ids.length * 3);
        const col = new Float32Array(o.E.ids.length * 3);
        o.E.group.forEach((g, i) => { C.set(O_COL[g] || "#fff"); col.set([C.r, C.g, C.b], 3 * i); });
        const g = new THREE.BufferGeometry();
        g.setAttribute("position", new THREE.BufferAttribute(o.pos, 3).setUsage(THREE.DynamicDrawUsage));
        g.setAttribute("color", new THREE.BufferAttribute(col, 3));
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.5);
        o.pts = new THREE.Points(g, new THREE.PointsMaterial({ size: 3, sizeAttenuation: false, vertexColors: true, map: dotTex, alphaTest: 0.35, transparent: true, depthWrite: false }));
        o.pts.renderOrder = 2; scene.add(o.pts);
      } catch (e) { o.on = false; console.warn("others", e); }
    }
    if (o.pts) o.pts.visible = o.on;
    renderUI();
  }
  function othersRows() {
    const o = G.others;
    if (!o.on || !o.E) return "";
    const n = {}, alt = {};
    o.E.group.forEach((g, i) => { n[g] = (n[g] || 0) + 1; (alt[g] ||= []).push(o.E.r[i] - RE); });
    const med = (a) => a.sort((x, y) => x - y)[a.length >> 1];
    return Object.keys(n).map((g) => `<div class="gl-row"><i style="background:${O_COL[g]}"></i><span>${O_NAME[g] || g} · ${Math.round(med(alt[g]) / 10) * 10} km</span><b>${n[g].toLocaleString()}</b></div>`).join("") +
      `<p class="dim tiny" style="margin:2px 8px 6px">Kuiper is Amazon's network, still being launched. OneWeb flies more than twice as high, so it needs far fewer satellites, but the signal travels farther.</p>`;
  }
  $("gu-others").addEventListener("click", toggleOthers);

  // ------------------------------------------------------------- picking and the life story
  let down = null;
  canvas.addEventListener("pointerdown", (e) => { if (G.on) down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
  canvas.addEventListener("pointerup", (e) => {
    if (!G.on || !down || !pts) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 8 || performance.now() - down.t > 450;
    down = null;
    if (moved) return;
    const r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    let best = null, bd = e.pointerType === "touch" ? 26 : 14;
    for (let i = 0; i < G.E.ids.length; i++) {
      if (!passes(i)) continue;
      V.fromArray(pos, 3 * i);
      if (hidden(V)) continue;
      V.project(cam);
      if (V.z > 1) continue;
      const d = Math.hypot((V.x + 1) / 2 * r.width - x, (1 - V.y) / 2 * r.height - y);
      if (d < bd) { bd = d; best = i; }
    }
    select(best);
  });
  function hidden(p) {                   // behind the Earth from the camera?
    const c = cam.position;
    V2.copy(p).sub(c);
    const a = V2.dot(V2), b = 2 * c.dot(V2), cc = c.dot(c) - 1, disc = b * b - 4 * a * cc;
    if (disc < 0) return false;
    const t1 = (-b - Math.sqrt(disc)) / (2 * a);
    return t1 > 0 && t1 < 1;
  }
  function select(i) {
    G.sel = i; G.mates = new Set(); G.story = null; G.trackAt = 0;
    if (i == null) { ringLine.visible = trackLine.visible = false; $("globe-card").classList.add("hidden"); document.documentElement.classList.remove("earth-card"); recolor(); fit(); return; }
    const E = G.E, f = G.fleet, t = G.t, om = f.raanAt(i, t);
    for (let j = 0; j < E.ids.length; j++) {
      if (j === i) continue;
      const same = E.shell[i] >= 0 ? E.shell[j] === E.shell[i] : Math.abs(E.inc[j] - E.inc[i]) < 0.6 && Math.abs(E.r[j] - E.r[i]) < 15;
      if (same && Math.abs(((f.raanAt(j, t) - om + 540) % 360) - 180) < 1.2) G.mates.add(j);
    }
    recolor(); card();
    const id = E.ids[i];
    G.storyFor = id;
    fetch(`/api/sat/${id}`).then((r) => (r.ok ? r.json() : null)).then((s) => { if (G.storyFor === id) { G.story = s; card(); } }).catch(() => {});
  }
  const fmtDate = (d) => new Date(`${d}T12:00:00`).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
  const clock = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  function ago(days) { return days < 45 ? `${days} days ago` : days < 600 ? `${Math.round(days / 30.4)} months ago` : `${(days / 365.25).toFixed(1).replace(/\.0$/, "")} years ago`; }
  function soon(d) { return d < 2 ? "in a day or two" : d < 7 ? "within a week" : d < 30 ? `in about ${Math.round(d / 7)} weeks` : d < 365 ? `in about ${Math.round(d / 30.4)} months` : "in more than a year"; }
  function far(km) {
    if (km > AU) return `${(km / AU).toFixed(km > 10 * AU ? 0 : 1)} times the distance to the Sun`;
    if (km > 2 * MOON) return `${Math.round(km / MOON)} times the distance to the Moon`;
    return `${Math.round(km / 40075)} times around the equator`;
  }
  function spark(hist) {                 // altitude over the logged days
    if (!hist || hist.length < 2) return "";
    const a = hist.map((h) => h[1]), lo = Math.min(...a), hi2 = Math.max(...a), span = Math.max(1, hi2 - lo);
    const p = a.map((v, k) => `${(k / (a.length - 1) * 220).toFixed(1)},${(36 - (v - lo) / span * 30).toFixed(1)}`).join(" ");
    return `<div class="gc-spark"><svg viewBox="-2 0 224 40" preserveAspectRatio="none"><polyline points="${p}" fill="none" stroke="#e0935a" stroke-width="1.6"/></svg>
      <span class="dim tiny">Height over ${hist.length} days: ${Math.round(a[0])} → ${Math.round(a[a.length - 1])} km</span></div>`;
  }
  function card() {
    const i = G.sel, E = G.E;
    if (i == null) return;
    const s = G.story, st = E.stages[E.stage[i]], sh = E.shell[i] >= 0 ? E.shells.find((q) => q.id === E.shell[i]) : null;
    const lid = E.launches[E.launch[i]] || [];
    const P = [];
    const launched = s?.launched || lid[1];
    if (launched) {
      const age = s?.age_days ?? Math.round((Date.now() - new Date(`${launched}T12:00:00`)) / 864e5);
      const mates = s?.launch_total ? ` with ${s.launch_total - 1} others: ${s.launch_in_orbit} still up${s.launch_came_down ? `, ${s.launch_came_down} came down` : ""}` : "";
      P.push(`Launched <b>${fmtDate(launched)}</b>${(s?.launch_estimated ?? lid[2]) ? " (about)" : ""}, ${ago(age)}${mates}.`);
    }
    const alt = s?.alt_km ?? E.alt[i], spd = s?.speed_kms ?? Math.sqrt(398600.4418 / E.r[i]), per = s?.period_min ?? 2 * Math.PI * Math.sqrt(E.r[i] ** 3 / 398600.4418) / 60;
    P.push(`Flies <b>${Math.round(alt)} km</b> up${sh ? ` in the ${shellName(sh)} shell, one of ${sh.count.toLocaleString()}` : ""}. Once around Earth every <b>${per.toFixed(0)} min</b> at <b>${spd.toFixed(1)} km/s</b> (${Math.round(spd * 3600).toLocaleString()} km/h).`);
    if (s?.revs) P.push(`About <b>${(Math.round(s.revs / 100) * 100).toLocaleString()} orbits</b> so far: ${(s.distance_km / 1e9 >= 1 ? `${(s.distance_km / 1e9).toFixed(1)} billion` : `${Math.round(s.distance_km / 1e6)} million`)} km, ${far(s.distance_km)}.`);
    if (G.places) P.push(`<span class="gc-over">${G.places}</span>`);
    if (s && (st === "coming_down" || st === "retiring") && s.rate_km_day < -0.05)
      P.push(`Sinking about <b>${Math.abs(s.rate_km_day).toFixed(s.rate_km_day > -1 ? 2 : 1)} km a day</b>${s.rate_from === "drag" ? " (from air drag)" : ""}.` +
        (s.days_left != null && st === "coming_down" ? ` Rough guess: back in the atmosphere ${soon(s.days_left)}, where it burns up.` : ""));
    if (st === "climbing") P.push("Still climbing toward its shell on its own thrusters.");
    const np = s?.next_passes?.[0];
    if (np) P.push(`Next over your sky: <b>${clock(np.start)}</b>, up to ${Math.round(np.max_el)}° from the ${esc(np.from)}${np.eye ? ". <b>You could see it</b>: sunlit over a dark sky." : "."}`);
    else if (s && !window.__skyDemo) P.push(`<span class="dim">Not over your sky in the next day.</span>`);
    $("globe-card").innerHTML = `<div class="gc-head"><span class="kicker">Life story</span><button id="gc-close" class="round" aria-label="Close">✕</button></div>
      <div class="gc-title">${esc(E.names[i])}</div>
      <div class="gc-badges"><span class="badge" style="background:${STAGE_COL[st]}22;color:${STAGE_COL[st]}">${esc(STAGE_NAME[st] || st)}</span>${E.dtc[i] ? `<span class="badge b-binoculars">Direct to Cell</span>` : ""}${G.lockIdx === i ? `<span class="badge" style="background:#3dff7c;color:#140a04">Your dish is on it</span>` : ""}</div>
      ${P.map((x) => `<p>${x}</p>`).join("")}${spark(s?.history)}
      ${G.mates.size ? `<p class="dim tiny">Lit up: ${G.mates.size} satellites sharing its orbital plane, spaced around the same ring.</p>` : ""}`;
    $("gc-close").addEventListener("click", () => select(null));
    const open = $("globe-card").classList.contains("hidden");
    $("globe-card").classList.remove("hidden"); document.documentElement.classList.add("earth-card");
    if (open) { placeCard(); fit(); }
  }
  function updateTrack() {               // the ground track for the next orbit and the places it crosses
    const i = G.sel, f = G.fleet, out = [], p = [0, 0, 0], names = [];
    let last = null;
    for (let k = 0; k <= 96; k++) {
      const t = G.t + k * 60;
      f.ecef(i, t, p);
      const { lat, lon } = latLonOf(...p), n = Math.hypot(...p);
      out.push([p[0] / n * 1.004, p[2] / n * 1.004, -p[1] / n * 1.004]);
      const name = placeAt(lat, lon);
      if (name !== last) { names.push([name, k]); last = name; }
    }
    setLine(trackLine, out);
    const [now0, ...next] = names;
    const fut = next.filter(([n], q) => n !== now0[0] || q > 0).slice(0, 2);
    const txt = `Right now it's over <b>${esc(now0[0])}</b>` + (fut.length ? `; next ${fut.map(([n, k]) => `${esc(n)} in ${k} min`).join(", then ")}.` : ".");
    if (txt !== G.places) { G.places = txt; card(); }
  }

  // ------------------------------------------------------------- open / close / frame
  function open() {
    if (G.on) return;
    G.on = true; G.t = now(); G.speed = 1;
    document.documentElement.classList.add("earth");
    $("globe-ui").classList.remove("hidden"); $("globe-labels").classList.remove("hidden");
    ctl.enabled = true;
    placeYou();
    const dir = you.lengthSq() ? you.clone() : new THREE.Vector3(1, 0.4, 0).normalize();
    const tilt = dir.clone().add(new THREE.Vector3(0, -0.35, 0)).normalize();       // look a little north over you
    cam.position.copy(dir).multiplyScalar(1.12); ctl.target.set(0, 0, 0); cam.up.set(0, 1, 0);
    flyTo(tilt, fitDistance(), 2200);
    renderUI(); fit(); if (!G.loading) G.loadP = load();
  }
  function close() {
    if (!G.on) return;
    G.on = false; ctl.enabled = false;
    document.documentElement.classList.remove("earth", "earth-card");
    for (const id of ["globe-ui", "globe-card", "globe-labels"]) $(id).classList.add("hidden");
    G.sel = null; G.mates = new Set(); ringLine.visible = trackLine.visible = false;
    if (G.E) recolor();
  }
  const Q = new THREE.Quaternion();
  function flyTo(dir, dist, ms = 1400) {          // turn the camera around the Earth to look at dir
    const from = cam.position.clone().normalize(), to = dir.clone().normalize();
    G.anim = { t0: performance.now(), ms, from, q: new THREE.Quaternion().setFromUnitVectors(from, to), d0: cam.position.length(), d1: dist ?? cam.position.length() };
  }
  function fitDistance() {               // far enough that the whole Earth fits the narrower side of the screen
    const v = cam.fov / 2 * D2R, h = Math.atan(Math.tan(v) * innerWidth / innerHeight);
    return Math.min(14, 1 / Math.sin(0.72 * Math.min(v, h)));
  }
  function placeCard() {
    if (innerWidth > 700) $("globe-card").style.top = `${$("hud-left").getBoundingClientRect().bottom + 8}px`;
    else $("globe-card").style.top = "";
  }
  function fit() {                        // centre the Earth in the space the panels leave
    const w = innerWidth, h = innerHeight;
    cam.aspect = w / h;
    const right = w > 700 ? Math.min($("globe-ui").offsetWidth + 24, w * 0.4) : 0;
    const left = w > 700 && G.sel != null ? Math.min($("globe-card").offsetWidth + 24, w * 0.4) : 0;
    const bottom = w <= 700 ? Math.min((G.sel != null ? $("globe-card") : $("globe-ui")).offsetHeight, h * 0.6) : 0;
    const sx = Math.round((right - left) / 2), sy = Math.round(bottom / 2);
    if (sx || sy) cam.setViewOffset(w, h, sx, sy, w, h); else cam.clearViewOffset();
    cam.updateProjectionMatrix();
  }
  new ResizeObserver(() => G.on && fit()).observe($("globe-ui"));
  new ResizeObserver(() => G.on && fit()).observe($("globe-card"));

  const labels = { you: $("gl-you"), lock: $("gl-lock"), sel: $("gl-sel") };
  function label(el, p, text, show) {
    if (!show || hidden(p)) { el.style.display = "none"; return; }
    V.copy(p).project(cam);
    if (V.z > 1) { el.style.display = "none"; return; }
    if (el.textContent !== text) el.textContent = text;
    el.style.display = "block";
    el.style.transform = `translate(${((V.x + 1) / 2 * innerWidth).toFixed(1)}px, ${((1 - V.y) / 2 * innerHeight).toFixed(1)}px)`;
  }
  function frame(dt, nowMs) {
    if (G.anim) {
      const a = G.anim, k = Math.min(1, (nowMs - a.t0) / a.ms), e = 1 - Math.pow(1 - k, 3);
      cam.position.copy(a.from).applyQuaternion(Q.identity().slerp(a.q, e)).setLength(a.d0 + (a.d1 - a.d0) * e);
      if (k >= 1) G.anim = null;
    }
    G.t = G.speed === 1 ? now() : G.t + dt * G.speed;
    const t = G.t;
    const s = sunECI(t), g = gmst(t), cg = Math.cos(g), sg = Math.sin(g);
    earthMat.uniforms.sun.value.set(cg * s[0] + sg * s[1], s[2], -(-sg * s[0] + cg * s[1]));
    if (G.fleet) {
      G.fleet.positions(t, pos);
      pts.geometry.attributes.position.needsUpdate = true;
      if (G.others.on && G.others.fleet) { G.others.fleet.positions(t, G.others.pos); G.others.pts.geometry.attributes.position.needsUpdate = true; }
      const lock = G.speed === 1 && S.live !== false ? S.frame?.lock : null;
      const li = lock ? G.idPos.get(lock.norad_id) : undefined;
      G.lockIdx = li ?? null;
      const hp = hi.geometry.attributes.position, hc = hi.geometry.attributes.color;
      let n = 0;
      if (li != null) { hp.setXYZ(n, pos[3 * li], pos[3 * li + 1], pos[3 * li + 2]); hc.setXYZ(n, LIVE.r, LIVE.g, LIVE.b); n++;
        if (you.lengthSq()) setLine(beam, [[you.x * 1.001, you.y * 1.001, you.z * 1.001], [pos[3 * li], pos[3 * li + 1], pos[3 * li + 2]]]); } else beam.visible = false;
      if (G.sel != null) { hp.setXYZ(n, pos[3 * G.sel], pos[3 * G.sel + 1], pos[3 * G.sel + 2]); hc.setXYZ(n, PICK.r, PICK.g, PICK.b); n++; }
      hi.geometry.setDrawRange(0, n); hp.needsUpdate = hc.needsUpdate = true;
      lp.visible = !!G.filter?.startsWith("L:");
      if (lp.visible) {
        const lid = G.filter.slice(2), L = G.E.launch, a = lp.geometry.attributes.position;
        const k = G.E.launches.findIndex((l) => l[0] === lid);
        let m = 0;
        for (let i = 0; i < L.length && m < LP_MAX; i++) if (L[i] === k) a.setXYZ(m++, pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]);
        lp.geometry.setDrawRange(0, m); a.needsUpdate = true;
      }
      if (G.sel != null) {
        setLine(ringLine, G.fleet.ring(G.sel, t));
        if (nowMs - G.trackAt > (G.speed === 1 ? 2000 : 250)) { G.trackAt = nowMs; updateTrack(); }
      }
      label(labels.lock, V2.set(pos[3 * li] ?? 0, pos[3 * li + 1] ?? 0, pos[3 * li + 2] ?? 0).clone(), lock ? `Your dish → ${lock.name}` : "", li != null && G.sel !== li);
      label(labels.sel, new THREE.Vector3().fromArray(pos, 3 * (G.sel ?? 0)), G.sel != null ? G.E.names[G.sel] : "", G.sel != null);
    }
    label(labels.you, you.clone().multiplyScalar(1.001), window.__skyDemo ? "Demo dish" : "You", you.lengthSq() > 0);
    $("gu-time").textContent = G.speed === 1 ? "" : new Date(t * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
    ctl.update(dt);
    renderer.render(scene, cam);
  }
  function resize() { if (G.on) { fit(); placeCard(); } sizePoints(); }
  async function ready() { open(); await G.loadP; return !!G.E; }
  // every Starlink's id and name, for Find, without opening the Earth view
  async function catalog() { if (!G.E) { if (!G.loading) G.loadP = load(); await G.loadP; } return G.E; }
  function setMode(mode, filter) { G.mode = mode || "shell"; G.filter = filter || null; select(null); if (G.E) { recolor(); renderUI(); } else ready().then(() => { G.mode = mode || "shell"; G.filter = filter || null; recolor(); renderUI(); }); }
  async function focus(id) {
    if (!(await ready())) return;
    const i = G.idPos.get(id);
    if (i == null) return;
    G.filter = null; select(i); renderUI();
    G.fleet.positions(G.t, pos); setTimeout(() => flyTo(V.fromArray(pos, 3 * i).clone()), G.anim ? 2300 : 0);
  }
  async function focusLaunch(lid) {
    if (!(await ready())) return;
    if (lid === "newest") {           // the latest launch with most of its satellites still together
      const n = new Map(); G.E.launch.forEach((li) => n.set(li, (n.get(li) || 0) + 1));
      lid = G.E.launches.map((l, k) => [l[0], n.get(k) || 0]).filter(([, c]) => c >= 10).sort().pop()?.[0];
    }
    if (!lid) return;
    select(null); G.filter = `L:${lid}`; recolor(); renderUI();
    G.fleet.positions(G.t, pos);
    const c = new THREE.Vector3();
    G.E.launch.forEach((li, i) => { if (G.E.launches[li]?.[0] === lid) c.add(V.fromArray(pos, 3 * i)); });
    if (c.lengthSq() > 1e-6) setTimeout(() => flyTo(c), G.anim ? 2300 : 0);
  }
  function setSpeed(x) { G.speed = x; if (x === 1) G.t = now(); renderUI(); }
  const zoomable = (on) => { ctl.enableZoom = on; };
  return { open, close, frame, resize, zoomable, setMode, focus, focusLaunch, setSpeed, catalog, get on() { return G.on; }, debug: G };
}
