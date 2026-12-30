// Sky Dome: Starlink satellite tracking + Ku-band rain-fade scanner. Three.js front end.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { initExplore } from "./explore.js";
import { initGlobe } from "./globe.js";
import { initGame } from "./game.js";
import { initFind } from "./find.js";
import { PLACES, bearingKm, floorFrac, groundName, labelPriority } from "./places.js";

// ---------------------------------------------------------------- constants
const R = 100;                 // dome radius (scene units)
const KM = R / 30;             // scene units per km for the ground/radar layer (dome ≈ 30 km)
const RAIN_TOP_KM = 5;         // freezing-level-ish top of the rain layer
const TRAIL_TAU = 6;           // s, sweep sparkle decay
const STORM_WINDOW = 1800;     // s of fade samples shown
const DISH_TOP = new THREE.Vector3(0, 5.4, 0);
const BEAM_FROM = DISH_TOP.clone();     // Sky Finder moves it below the camera
let GLOBE = null, GAME = null, FIND = null;                       // Earth view (globe.js)
let EX = null;                          // Explore panel + Sky Finder (explore.js)
const COL = {
  live: new THREE.Color("#3dff7c"), brand: new THREE.Color("#e0935a"), rain: new THREE.Color("#ffb547"),   // live = beam only; rain = start of the rain-fade scale
  magenta: new THREE.Color("#ff3fae"), crimson: new THREE.Color("#ff4d6a"),
  dim: new THREE.Color("#33383d"), white: new THREE.Color("#f3f5f6"),
  horizon: new THREE.Color("#101316"),
};

// ---------------------------------------------------------------- state
const S = {
  view: "sky", meta: null, frame: null, clockOffset: null, connected: false, lastMsg: 0,
  sats: new Map(),            // norad -> {name, az, el, range_km, alt_km, p, vel, t, disp, born, gone}
  events: [],                 // [t, idx, snr, az, el, (cached xyz)]
  ticks: [],                  // [t, sq, beam_az, beam_el, fade, norm_fade, lock_id, lock_err]
  handoffs: [], sq: [],       // sq: [t, signal_quality] for a 10 s median
  live: true, playhead: 0, playing: false, speed: 1,
  hover: null, pinned: null, skymap: [], lastLock: null,
  layers: { geo: true, obs: true, cov: false, labels: true, spin: true, places: true, others: true, planes: true },
};
const nowServer = () => Date.now() / 1000 + (S.clockOffset ?? 0);
const tView = () => (S.live ? nowServer() : S.playhead);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ---------------------------------------------------------------- geometry helpers
function azelTo(out, az, el, r = R) {
  const a = az * Math.PI / 180, e = el * Math.PI / 180;
  return out.set(r * Math.cos(e) * Math.sin(a), r * Math.sin(e), -r * Math.cos(e) * Math.cos(a));
}
const azel = (az, el, r = R) => azelTo(new THREE.Vector3(), az, el, r);
const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
const compass = (az) => COMPASS[Math.round(((az % 360) + 360) % 360 / 45) % 8];
function fadeColor(f, out = new THREE.Color()) {        // amber -> magenta by slant-normalized fade
  return out.copy(COL.rain).lerp(COL.magenta, Math.min(1, f / 0.25));
}
function glowTexture() {
  const c = document.createElement("canvas"); c.width = c.height = 128;
  const ctx = c.getContext("2d"), g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.16, "rgba(255,255,255,0.95)");
  g.addColorStop(0.32, "rgba(255,255,255,0.32)"); g.addColorStop(0.6, "rgba(255,255,255,0.08)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
const GLOW = glowTexture();

// Points layers are written in place (no per-frame allocations).
function pointsLayer(capacity, size, opacity = 1) {
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(capacity * 3), col = new Float32Array(capacity * 3);
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setDrawRange(0, 0);
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), R * 3);
  const mat = new THREE.PointsMaterial({ size, map: GLOW, vertexColors: true, transparent: true, opacity,
    depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true, fog: false });
  const p = new THREE.Points(geo, mat);
  p.frustumCulled = false;
  p.userData.w = { pos, col, cap: capacity, n: 0 };
  return p;
}
function wBegin(layer) { const w = layer.userData.w; w.n = 0; return w; }
function wPush(w, x, y, z, r, g, b) {
  if (w.n >= w.cap) return;
  const i = w.n * 3;
  w.pos[i] = x; w.pos[i + 1] = y; w.pos[i + 2] = z; w.col[i] = r; w.col[i + 1] = g; w.col[i + 2] = b;
  w.n++;
}
function wEnd(layer) {
  const g = layer.geometry, n = layer.userData.w.n;
  for (const a of [g.attributes.position, g.attributes.color]) { a.clearUpdateRanges(); a.addUpdateRange(0, n * 3); a.needsUpdate = true; }
  g.setDrawRange(0, n);
}
function linesLayer(capacity) {      // capacity in segments; written with wPush (two points per segment)
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(capacity * 6), col = new Float32Array(capacity * 6);
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage));
  geo.setDrawRange(0, 0);
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), R * 3);
  const l = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true,
    blending: THREE.AdditiveBlending, depthWrite: false }));
  l.frustumCulled = false;
  l.userData.w = { pos, col, cap: capacity * 2, n: 0 };
  return l;
}

// Fat lines: a fixed width in screen pixels, so they stay visible on a phone.
const FAT = [];
function fatLine(points, { color = 0xffffff, width = 1, opacity = 1, dashed = false, dash = 2, gap = 2, additive = false } = {}) {
  const geo = new LineGeometry();
  geo.setPositions(points.flatMap((p) => [p.x, p.y, p.z]));
  const mat = new LineMaterial({ color, linewidth: width, transparent: true, opacity, depthWrite: false,
    dashed, dashSize: dash, gapSize: gap });
  if (additive) mat.blending = THREE.AdditiveBlending;
  mat.resolution.set(innerWidth, innerHeight);
  FAT.push(mat);
  const l = new Line2(geo, mat);
  if (dashed) l.computeLineDistances();
  return l;
}
function setSegment(line, a, b) {   // move a 2-point fat line in place
  const arr = line.geometry.attributes.instanceStart.data;
  arr.array[0] = a.x; arr.array[1] = a.y; arr.array[2] = a.z; arr.array[3] = b.x; arr.array[4] = b.y; arr.array[5] = b.z;
  arr.needsUpdate = true;
}

// Labels: crisp text that keeps the same on-screen size at any zoom.
const LABELS = [];
const LABEL_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, "Segoe UI", sans-serif';
function makeLabel(text, { color = "#a6acb2", bg = null, px = 13, weight = 600, anchorY = 0.5 } = {}) {
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false, depthTest: false, sizeAttenuation: false }));
  sp.userData = { color, bg, px, weight, text: null, w: 1, h: 1 };
  sp.center.set(0.5, anchorY);
  sp.renderOrder = 10;
  setLabel(sp, text);
  LABELS.push(sp);
  return sp;
}
function setLabel(sp, text) {
  const u = sp.userData;
  if (u.text === text) return;
  u.text = text;
  const k = 3, c = document.createElement("canvas"), ctx = c.getContext("2d");
  const font = `${u.weight} ${u.px * k}px ${LABEL_FONT}`;
  ctx.font = font;
  const tw = ctx.measureText(text).width;
  const padX = (u.bg ? u.px * 0.75 : 3) * k, padY = (u.bg ? u.px * 0.32 : 3) * k;
  c.width = Math.ceil(tw + padX * 2); c.height = Math.ceil(u.px * k * 1.3 + padY * 2);
  ctx.font = font; ctx.textBaseline = "middle"; ctx.textAlign = "center";
  if (u.bg) { ctx.fillStyle = u.bg; ctx.beginPath(); ctx.roundRect(0, 0, c.width, c.height, c.height / 2); ctx.fill(); }
  else { ctx.shadowColor = "rgba(0,0,0,0.95)"; ctx.shadowBlur = 5 * k; }
  ctx.fillStyle = u.color;
  ctx.fillText(text, c.width / 2, c.height / 2 + k * 0.5);
  sp.material.map?.dispose();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace; tex.generateMipmaps = false; tex.minFilter = THREE.LinearFilter;
  sp.material.map = tex; sp.material.needsUpdate = true;
  u.w = c.width / k; u.h = c.height / k;
  scaleLabel(sp);
}
function scaleLabel(sp) {
  const f = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / Math.max(1, innerHeight);
  sp.scale.set(sp.userData.w * f, sp.userData.h * f, 1);
}
const withColorspace = (frag) => frag.replace(/}\s*$/, "\n#include <colorspace_fragment>\n}");   // includes need their own line

// ---------------------------------------------------------------- scene
const canvas = $("scene");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });   // alpha: Sky Finder draws over the camera
// Reduce Motion (iPhone: Settings > Accessibility > Motion): no spinning, pulsing or camera flights. Read live.
const CALM = matchMedia("(prefers-reduced-motion: reduce)");
let pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
renderer.setPixelRatio(pixelRatio);
renderer.setClearColor(0x060708, 1);
const scene = new THREE.Scene();
scene.fog = new THREE.Fog(COL.horizon, 600, 1600);
const camera = new THREE.PerspectiveCamera(48, 1, 0.5, 6000);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true; controls.dampingFactor = 0.08;
controls.minDistance = 40; controls.maxDistance = 600; controls.maxPolarAngle = Math.PI * 0.495;
controls.rotateSpeed = 0.7; controls.autoRotateSpeed = 0.3;
controls.target.set(0, 18, 0);

const G = {};   // named objects

function buildStatic() {
  // sky gradient + faint far stars (both follow the camera, so they are always "infinitely" far)
  G.skybox = new THREE.Group(); scene.add(G.skybox);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(2500, 48, 24), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { cTop: { value: new THREE.Color("#020303") }, cHor: { value: COL.horizon }, cLow: { value: new THREE.Color("#060708") } },
    vertexShader: "varying vec3 vD; void main(){ vD = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: withColorspace(`uniform vec3 cTop, cHor, cLow; varying vec3 vD;
      void main(){ float y = vD.y;
        vec3 c = y > 0.0 ? mix(cHor, cTop, pow(smoothstep(0.0, 0.75, y), 0.55)) : mix(cHor, cLow, smoothstep(0.0, -0.2, y));
        gl_FragColor = vec4(c, 1.0); }`),
  }));
  sky.renderOrder = -10; G.skybox.add(sky); G.sky = sky;
  const nStars = 1400, sp = new Float32Array(nStars * 3), sc = new Float32Array(nStars * 3);
  for (let i = 0; i < nStars; i++) {
    const u = Math.random(), v = Math.random() * 0.94 + 0.03;   // upper hemisphere only
    const th = 2 * Math.PI * u, y = v, r = Math.sqrt(1 - y * y);
    sp.set([2300 * r * Math.cos(th), 2300 * y, 2300 * r * Math.sin(th)], i * 3);
    const b = 0.18 + Math.pow(Math.random(), 3) * 0.45;
    sc.set([b * 0.95, b * 0.97, b], i * 3);
  }
  const sg = new THREE.BufferGeometry();
  sg.setAttribute("position", new THREE.BufferAttribute(sp, 3)); sg.setAttribute("color", new THREE.BufferAttribute(sc, 3));
  G.stars = new THREE.Points(sg, new THREE.PointsMaterial({ size: 1.4 * pixelRatio, sizeAttenuation: false, vertexColors: true,
    depthWrite: false, fog: false, transparent: true }));
  G.stars.renderOrder = -9; G.skybox.add(G.stars);

  // ground: dark, faint range rings near the dish, fading into the horizon haze
  const ground = new THREE.Mesh(new THREE.CircleGeometry(1700, 96), new THREE.ShaderMaterial({
    depthWrite: true, fog: false,
    uniforms: { cNear: { value: new THREE.Color("#0b0d0f") }, cFar: { value: COL.horizon }, cRing: { value: new THREE.Vector3(0.085, 0.088, 0.092) }, cPool: { value: new THREE.Vector3(0.018, 0.019, 0.02) } },
    vertexShader: "varying vec2 vP; void main(){ vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: withColorspace(`uniform vec3 cNear, cFar, cRing, cPool; varying vec2 vP;
      void main(){ float d = length(vP);
        vec3 c = mix(cNear, cFar, smoothstep(140.0, 1500.0, d));
        c += cPool * (1.0 - smoothstep(20.0, 104.0, d));
        float q = d / 50.0; float g = abs(fract(q - 0.5) - 0.5) / max(fwidth(q), 1e-4);
        c += cRing * (1.0 - min(g, 1.0)) * (1.0 - smoothstep(110.0, 320.0, d)) * 0.3;
        gl_FragColor = vec4(c, 1.0); }`),
  }));
  ground.rotation.x = -Math.PI / 2; ground.position.y = -0.5;
  G.ground = ground; scene.add(ground);

  // lights for the dish model
  scene.add(new THREE.HemisphereLight(0xeceff1, 0x101214, 1.1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(60, 140, 50); scene.add(sun);

  // glass dome: a faint graphite shell with a soft copper rim
  G.grid = new THREE.Group(); scene.add(G.grid);
  const shell = new THREE.Mesh(new THREE.SphereGeometry(R, 72, 36, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
    uniforms: { glass: { value: new THREE.Color("#7f868d") }, rim: { value: new THREE.Color("#e0935a") } },
    vertexShader: `varying float vF; void main(){ vec4 wp = modelMatrix * vec4(position, 1.0);
      vec3 n = normalize(mat3(modelMatrix) * normal); vec3 v = normalize(cameraPosition - wp.xyz);
      vF = 1.0 - abs(dot(n, v)); gl_Position = projectionMatrix * viewMatrix * wp; }`,
    fragmentShader: withColorspace(`uniform vec3 glass, rim; varying float vF;
      void main(){ gl_FragColor = vec4(glass * (0.006 + 0.11 * pow(vF, 4.0)) + rim * 0.17 * pow(vF, 14.0), 1.0); }`),
  }));
  G.grid.add(shell); G.shell = shell;
  for (const el of [30, 60]) {
    const pts = []; for (let a = 0; a <= 360; a += 3) pts.push(azel(a, el));
    G.grid.add(fatLine(pts, { color: 0x8b9299, width: 1, opacity: 0.32 }));
    const l = makeLabel(`${el}°`, { color: "#8d949b", px: 11 }); l.position.copy(azel(150, el + 2)); G.grid.add(l);
  }
  for (let az = 0; az < 360; az += 45) {
    const pts = []; for (let el = 0; el <= 90; el += 3) pts.push(azel(az, el));
    G.grid.add(fatLine(pts, az === 0 ? { color: 0xff4d6a, width: 1.2, opacity: 0.45 } : { color: 0x8b9299, width: 1, opacity: 0.14 }));
  }
  const top = makeLabel("straight up", { color: "#8d949b", px: 10 }); top.position.set(0, R + 4, 0); G.grid.add(top);

  // compass rim on the ground: horizon ring + ticks + cardinal letters
  const rim = new THREE.Mesh(new THREE.RingGeometry(R, R * 1.012, 180), new THREE.MeshBasicMaterial({
    color: 0xe0935a, transparent: true, opacity: 0.42, depthWrite: false, side: THREE.DoubleSide }));
  G.compassRim = new THREE.Group(); scene.add(G.compassRim);
  rim.rotation.x = -Math.PI / 2; rim.position.y = 0.05; G.compassRim.add(rim); G.rim = rim;
  const tv = [], tc = [];
  for (let az = 0; az < 360; az += 5) {
    const major = az % 30 === 0, len = az === 0 ? 7 : major ? 4.5 : 2, w = major ? 0.45 : 0.22;
    const c = az === 0 ? COL.crimson : new THREE.Color(major ? 0xb7bdc3 : 0x6d747a);
    const a = az * Math.PI / 180, dx = Math.sin(a), dz = -Math.cos(a), px = Math.cos(a), pz = Math.sin(a);
    const r0 = R * 1.014, r1 = r0 + len;
    const quad = [[r0, -w], [r1, -w], [r1, w], [r0, -w], [r1, w], [r0, w]];
    for (const [r, o] of quad) { tv.push(dx * r + px * o, 0.06, dz * r + pz * o); tc.push(c.r, c.g, c.b); }
  }
  const tg = new THREE.BufferGeometry();
  tg.setAttribute("position", new THREE.Float32BufferAttribute(tv, 3)); tg.setAttribute("color", new THREE.Float32BufferAttribute(tc, 3));
  G.compassRim.add(new THREE.Mesh(tg, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false })));
  for (const [t, az] of [["N", 0], ["E", 90], ["S", 180], ["W", 270]]) {
    const l = makeLabel(t, { color: t === "N" ? "#ff4d6a" : "#c9ced2", px: 17, weight: 700 });
    l.position.copy(azel(az, 0, R * 1.16)); l.position.y = 1.5; G.compassRim.add(l);
  }

  // the dish: mast + plate that faces where the real dish faces
  G.dish = new THREE.Group(); scene.add(G.dish);
  const metal = new THREE.MeshStandardMaterial({ color: 0x989da2, roughness: 0.5, metalness: 0.4 });
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.5, DISH_TOP.y, 16), metal);
  mast.position.y = DISH_TOP.y / 2; G.dish.add(mast);
  G.plate = new THREE.Group(); G.plate.position.copy(DISH_TOP); G.dish.add(G.plate);
  const face = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.45, 8.6), [metal, metal,
    new THREE.MeshStandardMaterial({ color: 0xf3f5f6, roughness: 0.55, metalness: 0.05, emissive: 0x1c1f22 }), metal, metal, metal]);
  face.position.y = 0.35; G.plate.add(face);
  const youGlow = document.createElement("canvas"); youGlow.width = youGlow.height = 128;
  { const ctx = youGlow.getContext("2d"), g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, "rgba(224,147,90,0.5)"); g.addColorStop(0.35, "rgba(224,147,90,0.13)"); g.addColorStop(1, "rgba(224,147,90,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128); }
  const yt = new THREE.CanvasTexture(youGlow); yt.colorSpace = THREE.SRGBColorSpace;
  const pad = new THREE.Mesh(new THREE.PlaneGeometry(26, 26), new THREE.MeshBasicMaterial({ map: yt, transparent: true,
    depthWrite: false, blending: THREE.AdditiveBlending }));
  pad.rotation.x = -Math.PI / 2; pad.position.y = 0.08; G.pad = pad; scene.add(pad);
  G.ping = new THREE.Mesh(new THREE.RingGeometry(0.92, 1, 64), new THREE.MeshBasicMaterial({ color: 0x3dff7c, transparent: true,
    depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }));
  G.ping.rotation.x = -Math.PI / 2; G.ping.position.y = 0.1; scene.add(G.ping);
  G.you = makeLabel("You", { color: "#f3f5f6", px: 11, weight: 600, anchorY: 1.6 }); G.you.position.set(0, 0, 0); scene.add(G.you);

  // dynamic layers
  G.cov = pointsLayer(16000, 2.2, 0.5);
  G.obs = pointsLayer(16000, 6.5, 0.5);
  G.obs.material.blending = THREE.NormalBlending;      // solid red patches, not a pink glow on the glass
  G.trails = pointsLayer(4000, 4.4);
  G.cellFade = pointsLayer(4000, 4.0);
  G.tails = pointsLayer(9000, 1.7);
  G.sats = pointsLayer(1500, 3.4);
  G.pulses = pointsLayer(8, 3.0);
  G.beamHalo = pointsLayer(2, 15);
  G.storm = linesLayer(4000);
  G.stormTips = pointsLayer(4000, 3.2);
  scene.add(G.cov, G.obs, G.trails, G.cellFade, G.tails, G.sats, G.pulses, G.beamHalo, G.storm, G.stormTips);

  // active beam: a soft wide glow under a bright core
  G.beamGlow = fatLine([DISH_TOP, new THREE.Vector3(0, R, 0)], { color: 0x3dff7c, width: 10, opacity: 0.16, additive: true });
  G.beam = fatLine([DISH_TOP, new THREE.Vector3(0, R, 0)], { color: 0xb8ffd0, width: 2.4, opacity: 1, additive: true });
  G.beam.frustumCulled = G.beamGlow.frustumCulled = false;
  scene.add(G.beamGlow, G.beam);
  G.lockLabel = makeLabel("", { color: "#140a04", bg: "rgba(61,255,124,0.95)", px: 12, weight: 700, anchorY: -0.9 });
  G.lockLabel.visible = false; scene.add(G.lockLabel);

  // selection ring for a tapped/hovered satellite
  G.sel = new THREE.Mesh(new THREE.RingGeometry(2.6, 3.1, 40), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true,
    opacity: 0.85, side: THREE.DoubleSide, depthWrite: false, depthTest: false }));
  G.sel.visible = false; scene.add(G.sel);
  // drop line: from the selected satellite straight down to the spot on the floor map it's over
  G.drop = fatLine([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)], { color: 0xf0bd94, width: 1.3, opacity: 0.6, dashed: true, dash: 1.6, gap: 1.6 });
  G.drop.visible = false; scene.add(G.drop);
  G.dropDot = new THREE.Mesh(new THREE.RingGeometry(1.3, 2.0, 32), new THREE.MeshBasicMaterial({ color: 0xf0bd94, transparent: true,
    opacity: 0.85, depthWrite: false, side: THREE.DoubleSide }));
  G.dropDot.rotation.x = -Math.PI / 2; G.dropDot.visible = false; scene.add(G.dropDot);

  G.radar = new THREE.Group(); scene.add(G.radar);
}

function buildMetaLayers(meta) {
  if (G.geo) scene.remove(G.geo);
  G.geo = new THREE.Group();
  const arc = meta.geo_arc || [];
  if (arc.length > 1) {
    G.geo.add(fatLine(arc.map(([az, el]) => azel(az, el, R * 0.995)), { color: 0xffe27a, width: 1.6, opacity: 0.75, dashed: true, dash: 2.2, gap: 1.8 }));
    for (const d of [-10, 10]) {
      G.geo.add(fatLine(arc.map(([az, el]) => azel(az, Math.max(0, el + d), R * 0.995)), { color: 0xffe27a, width: 1, opacity: 0.14 }));
    }
    const top = arc.reduce((a, b) => (b[1] > a[1] ? b : a));
    const l = makeLabel("TV satellites (dish avoids)", { color: "#ffe27a", px: 11 }); l.position.copy(azel(top[0], top[1] + 4)); G.geo.add(l);
  }
  scene.add(G.geo);
  buildRadar(meta.radar, 0);
}

// ---------------------------------------------------------------- radar plane
let radarAge = -1;
const texLoader = new THREE.TextureLoader();
function buildRadar(info, age) {
  if (!info || age === radarAge) return;
  radarAge = age;
  const old = [...G.radar.children];
  const size = info.tile_km * KM, demo = !!window.__skyDemo;      // the demo has no server, so no radar pictures
  let pending = 9;
  const group = new THREE.Group();
  const done = () => {
    if (--pending > 0) return;
    old.forEach((o) => { G.radar.remove(o); o.traverse((c) => { c.material?.map?.dispose(); c.material?.dispose(); c.geometry?.dispose(); }); });
  };
  if (!demo) for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const x = info.x + dx, y = info.y + dy;
      texLoader.load(`/api/radar/${info.z}/${x}/${y}.png?age=${age}`, (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size),
          new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.85, depthWrite: false }));
        m.rotation.x = -Math.PI / 2;
        m.position.set((dx + 0.5 - info.fx) * size, -0.2, (dy + 0.5 - info.fy) * size);
        group.add(m);
        done();
      }, undefined, done);
    }
  }
  G.radar.add(group);
  if (!G.radarFrame) {          // faint outline so the radar plane reads even with no echoes
    const h = 1.5 * size, y = -0.25;
    const ox = (0.5 - info.fx) * size - size / 2, oz = (0.5 - info.fy) * size - size / 2;
    const pts = [[-h, -h], [h, -h], [h, h], [-h, h], [-h, -h]].map(([x, z]) => new THREE.Vector3(x + ox + size / 2, y, z + oz + size / 2));
    G.radarFrame = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineDashedMaterial({ color: 0x4a5056, dashSize: 4, gapSize: 4, transparent: true, opacity: 0.6 }));
    G.radarFrame.computeLineDistances();
    scene.add(G.radarFrame);
  }
  $("legend").textContent = demo ? "Rain radar: off in the demo" : age ? `Rain radar: ${age} min ago` : "Rain radar: live";
}

// ---------------------------------------------------------------- camera presets
const CAMS = {
  orbit: { pos: new THREE.Vector3(150, 120, 170), target: new THREE.Vector3(0, 18, 0) },
  zenith: { pos: new THREE.Vector3(0, 290, 0.01), target: new THREE.Vector3(0, 0, 0) },
  horizon: { pos: new THREE.Vector3(0, 9, 215), target: new THREE.Vector3(0, 22, 0) },
};
let camAnim = null;
let camName = "orbit";
let lastInteract = performance.now();
// Pull back on portrait phones, short landscape screens, and when the story card takes part of a wide screen.
const camScale = () => {
  const h = Math.max(1, innerHeight), free = viewFree > 0 ? viewFree : innerWidth;
  const fit = free < innerWidth - 1 ? h / free : 0.95 / Math.min(1, camera.aspect);   // keep the whole compass rim in view
  return Math.max(1, fit, 480 / h);
};
let camFit = 0;                     // camScale when the camera distance was last fitted
const CAM_NAMES = { orbit: "3D", zenith: "Overhead", horizon: "Horizon" };
function markCam(name) {
  document.querySelectorAll("[data-cam]").forEach((b) => b.classList.toggle("on", b.dataset.cam === name));
  if (CAM_NAMES[name]) $("cam-name").textContent = CAM_NAMES[name];
  $("cam-btn").classList.toggle("on", name !== "earth");
  camMenu(false);
}
function camMenu(open) {
  $("cams").classList.toggle("hidden", !open);
  $("cam-btn").setAttribute("aria-expanded", String(open));
}
function setCam(name) {
  markCam(name);
  if (name === "earth") {
    if (EX?.exploring) EX.close();
    S.pinned = null; tip.classList.add("hidden");
    controls.enabled = false; GLOBE.open(); camName = "earth";
    return;
  }
  if (GLOBE?.on) { GLOBE.close(); controls.enabled = true; dispatchEvent(new Event("resize")); }
  const c = CAMS[name];
  camName = name;
  camAnim = { t0: performance.now(), from: camera.position.clone(), fromT: controls.target.clone(),
    to: c.pos.clone().multiplyScalar(camScale()), toT: c.target };
  savePrefs({ cam: name });
}
function stepCam() {
  if (!camAnim) return;
  const k = CALM.matches ? 1 : Math.min(1, (performance.now() - camAnim.t0) / 1100);
  const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
  camera.position.lerpVectors(camAnim.from, camAnim.to, e);
  controls.target.lerpVectors(camAnim.fromT, camAnim.toT, e);
  if (k >= 1) camAnim = null;
}

// ---------------------------------------------------------------- views
function setView(v) {
  S.view = v;
  savePrefs({ view: v });
  document.querySelectorAll("#views [data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === v));
  $("timeline").classList.toggle("hidden", v === "sky");
  if (v === "sky" && !S.live) goLive();
}
function applyVisibility() {
  const v = S.view, sky = v !== "storm", storm = v !== "sky";
  G.trails.visible = sky;
  G.sats.visible = G.tails.visible = sky && S.live;
  G.obs.visible = S.layers.obs && sky;
  G.cov.visible = S.layers.cov;
  if (G.geo) G.geo.visible = S.layers.geo && sky;
  if (G.others) G.others.visible = S.layers.others && sky && S.live;
  if (G.places) G.places.visible = S.layers.places && v !== "storm";     // the radar view has its own true-scale map
  G.radar.visible = storm;
  if (G.radarFrame) G.radarFrame.visible = storm;
  G.storm.visible = G.stormTips.visible = G.cellFade.visible = storm;
}

// ---------------------------------------------------------------- data: websocket + REST
function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.onopen = () => { S.connected = true; };
  const ping = setInterval(() => ws.readyState === 1 && ws.send("ping"), 20000);
  ws.onclose = () => { S.connected = false; clearInterval(ping); setTimeout(connect, 2000); };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    S.lastMsg = performance.now();
    if (msg.type === "frame") onFrame(msg);
    else if (msg.type === "status") S.dishError = msg.error;
  };
}

function onFrame(f) {
  // Smooth the clock offset: network jitter must not shove the time base around every frame.
  const off = f.t - Date.now() / 1000;
  S.clockOffset = S.clockOffset == null || Math.abs(off - S.clockOffset) > 2 ? off : S.clockOffset + (off - S.clockOffset) * 0.1;
  S.frame = f; S.dishError = null;
  if (window.__skyLive && !S.liveToldAt) {        // say once what's real in the live demo
    S.liveToldAt = Date.now();
    setTimeout(() => toast("<b>Live:</b> this is the developer's real Starlink dish (its area rounded to about 10 km) and the satellite it's on right now. Trees &amp; roof, Tonight and the dish's day are samples.", 12000), 2500);
  }
  // the dish moved to a new satellite (compare with the last one it had: it often passes through "no lock" between)
  if (f.lock) { if (S.lastLock != null && f.lock.norad_id !== S.lastLock && !S.preview) haptic("switch"); S.lastLock = f.lock.norad_id; }
  S.ticks.push([f.t, f.dish.signal_quality, f.beam?.az ?? null, f.beam?.el ?? null,
    f.storm.sample?.fade ?? null, f.storm.sample?.norm_fade ?? null, f.lock?.norad_id ?? null, f.lock?.err_deg ?? null]);
  for (const e of f.new_events) S.events.push(e);
  const cut = f.t - 6 * 3600;
  while (S.ticks.length && S.ticks[0][0] < cut) S.ticks.shift();
  while (S.events.length && S.events[0][0] < cut) S.events.shift();
  if (f.dish.signal_quality != null) S.sq.push([f.t, f.dish.signal_quality]);
  while (S.sq.length && S.sq[0][0] < f.t - 10) S.sq.shift();
  if (f.lock) S.lastLock = { name: f.lock.name, t: f.t };
  S.handoffs = f.handoffs || S.handoffs;
  if (f.sats) updateSats(f.sats, f.sats_t || f.t);
  if (f.others && !S.preview) updateOthers(f.others);
  updatePlanes(f.planes, f.t);
  planesNote();
  S.cells = f.cells;
  updateHud(f);
}

function updateSats(list, t) {
  const now = performance.now(), seen = new Set();
  for (const s of list) {
    seen.add(s.norad_id);
    let o = S.sats.get(s.norad_id);
    const p = azel(s.az, s.el);
    if (!o || o.gone) {
      o = { born: now, gone: 0, p, t, vel: new THREE.Vector3(), disp: p.clone(), tmp: new THREE.Vector3() };
      S.sats.set(s.norad_id, o);
    } else if (t > o.t) {
      o.vel.copy(p).sub(o.p).divideScalar(t - o.t);
      o.p = p; o.t = t;
    }
    o.norad_id = s.norad_id; o.name = s.name; o.az = s.az; o.el = s.el; o.range_km = s.range_km; o.alt_km = s.alt_km;
    o.sub_lat = s.sub_lat; o.sub_lon = s.sub_lon;
  }
  for (const [id, o] of S.sats) if (!seen.has(id) && !o.gone) o.gone = now;
}

async function loadMeta() {
  const meta = await (await fetch("/api/meta")).json();
  S.meta = meta;
  buildMetaLayers(meta);
  buildPlaces(meta);
  $("sel-rot").value = String(meta.frame.rot);
  $("chk-flip").checked = meta.frame.flip;
  const fm = meta.frame.meta || {};
  $("frame-note").textContent = meta.frame.calibrated
    ? `${meta.frame.key} · ${fm.passed ? "verified" : "provisional"}${fm.median_err_deg != null ? ` · ${fm.median_err_deg}° median` : ""}`
    : "uncalibrated (default transform)";
}
async function loadHistory() {
  const h = await (await fetch("/api/history?minutes=360")).json();
  const t0 = S.ticks.length ? S.ticks[0][0] : Infinity;
  S.ticks = h.ticks.filter((r) => r[0] < t0).concat(S.ticks);
  const e0 = S.events.length ? S.events[0][0] : Infinity;
  S.events = h.events.filter((r) => r[0] < e0).concat(S.events);
}
async function loadSkymap() {
  try { S.skymap = (await (await fetch("/api/skymap")).json()).cells; } catch { return; /* retry later */ }
  const obs = wBegin(G.obs), cov = wBegin(G.cov), v = new THREE.Vector3();
  S.envByCell = new Map(S.skymap.map((c) => [c[0], c[2]]));
  for (const [, , env, az, el] of S.skymap) {
    azelTo(v, az, el, R * 0.985);
    if (env <= 0.3) { const k = 0.75 + 0.8 * (0.3 - env); wPush(obs, v.x, v.y, v.z, COL.crimson.r * k, COL.crimson.g * k * 0.8, COL.crimson.b * k * 0.8); }
    else wPush(cov, v.x, v.y, v.z, COL.dim.r, COL.dim.g, COL.dim.b);
  }
  wEnd(G.obs); wEnd(G.cov);
  S.blockedPct = S.skymap.length ? Math.round(100 * obs.n / S.skymap.length) : null;
}

// ---------------------------------------------------------------- per-frame render of dynamic layers
function lowerBound(arr, t) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m][0] < t) lo = m + 1; else hi = m; } return lo; }
const V1 = new THREE.Vector3(), V2 = new THREE.Vector3(), V3 = new THREE.Vector3(), C1 = new THREE.Color();
const BEAM = { tip: new THREE.Vector3(0, R, 0), alpha: 0, hiddenAt: 0, color: new THREE.Color() };
const satList = [];
let stormShown = 0;

function renderDynamic(dt, nowMs) {
  const T = tView(), f = S.frame;
  const fresh = f && S.connected && !S.dishError && (nowMs - S.lastMsg) < 5000;

  // sweep sparkles from map writes: green = clear sky, red = blocked
  const tw = wBegin(G.trails);
  for (let i = lowerBound(S.events, T - 5 * TRAIL_TAU); i < S.events.length && S.events[i][0] <= T; i++) {
    const e = S.events[i];
    const k = Math.exp(-(T - e[0]) / TRAIL_TAU);
    if (k < 0.02) continue;
    if (!e[5]) e[5] = azel(e[3], e[4], R * 0.99);
    const c = e[2] >= 0.5 ? COL.live : COL.crimson, m = k * (e[2] >= 0.5 ? 1 : 0.7);
    wPush(tw, e[5].x, e[5].y, e[5].z, c.r * m, c.g * m, c.b * m);
  }
  wEnd(G.trails);

  // satellites: extrapolate between 2 s updates, then ease the drawn position (no jumps)
  satList.length = 0;
  const sw = wBegin(G.sats), tl = wBegin(G.tails);
  const ease = 1 - Math.exp(-dt / 0.35), now = nowServer(), lockId = fresh && S.live ? f.lock?.norad_id : null;
  if (S.preview) drawPreview(sw, tl, nowMs);
  else for (const [id, o] of S.sats) {
    let a = Math.min(1, (nowMs - o.born) / 1500);
    if (o.gone) { const g = 1 - (nowMs - o.gone) / 1200; if (g <= 0) { S.sats.delete(id); continue; } a = Math.min(a, g); }
    o.tmp.copy(o.p).addScaledVector(o.vel, Math.min(3, now - o.t));
    o.disp.lerp(o.tmp, ease);
    if (!o.gone) satList.push(o);
    if (!S.live) continue;
    const locked = id === lockId;
    const b = (locked ? 1.0 : 0.62) * a;
    if (locked) wPush(sw, o.disp.x, o.disp.y, o.disp.z, COL.live.r * b * 1.4, COL.live.g * b * 1.4, COL.live.b * b * 1.4);
    else wPush(sw, o.disp.x, o.disp.y, o.disp.z, b, b, b * 1.05);
    for (let j = 1; j <= 6; j++) {      // a short comet tail: where it was over the last few seconds
      const m = 0.3 * Math.pow(0.72, j) * a;
      wPush(tl, o.disp.x - o.vel.x * j * 0.85, o.disp.y - o.vel.y * j * 0.85, o.disp.z - o.vel.z * j * 0.85, m * 0.93, m * 0.96, m);
    }
  }
  wEnd(G.sats); wEnd(G.tails);

  // beam: from the dish to the satellite it is tracking (only when we actually know it)
  let target = null, fade = 0;
  if (S.preview) { /* the sky later: nobody knows which satellite the dish will pick */ }
  else if (S.live) {
    if (fresh && f.lock) {
      const o = S.sats.get(f.lock.norad_id);
      target = o && !o.gone ? o.disp : azelTo(V1, f.lock.az, f.lock.el);
    } else if (fresh && f.beam) target = azelTo(V1, f.beam.az, f.beam.el);
    if (fresh) fade = f.storm?.sample?.norm_fade || 0;
  } else {
    const i = lowerBound(S.ticks, T), r = S.ticks[Math.min(i, S.ticks.length - 1)];
    if (r && Math.abs(r[0] - T) < 4 && r[2] != null) { target = azelTo(V1, r[2], r[3]); fade = r[5] || 0; }
  }
  const showBeam = !!target && S.view !== "storm";
  if (showBeam) {
    if (BEAM.alpha < 0.05 && nowMs - BEAM.hiddenAt > 1500) BEAM.tip.copy(target);      // fresh lock: appear in place
    else BEAM.tip.lerp(target, 1 - Math.exp(-dt / 0.12));                              // quick handoff: slide over
  } else if (BEAM.alpha > 0.05) BEAM.hiddenAt = nowMs;
  BEAM.alpha += ((showBeam ? 1 : 0) - BEAM.alpha) * (1 - Math.exp(-dt / 0.22));
  const vis = BEAM.alpha > 0.01;
  G.beam.visible = G.beamGlow.visible = G.beamHalo.visible = vis; G.pulses.visible = vis && !CALM.matches;
  if (vis) {
    setSegment(G.beam, BEAM_FROM, BEAM.tip); setSegment(G.beamGlow, BEAM_FROM, BEAM.tip);
    const k = S.view === "fusion" ? Math.min(1, fade / 0.2) : 0;      // FUSION: the beam shifts to magenta in rain
    BEAM.color.copy(COL.live).lerp(COL.magenta, k);
    G.beam.material.color.copy(BEAM.color).lerp(COL.white, 0.55 * (1 - k));
    G.beam.material.opacity = BEAM.alpha * (1 - 0.5 * k);
    G.beamGlow.material.color.copy(BEAM.color);
    G.beamGlow.material.opacity = 0.16 * BEAM.alpha * (0.85 + 0.15 * Math.sin(nowMs / 300));
    const hw = wBegin(G.beamHalo), hb = BEAM.alpha * (0.75 + 0.25 * Math.sin(nowMs / 260));
    wPush(hw, BEAM.tip.x, BEAM.tip.y, BEAM.tip.z, BEAM.color.r * hb, BEAM.color.g * hb, BEAM.color.b * hb);
    wEnd(G.beamHalo);
    const pw = wBegin(G.pulses);        // data packets riding the beam
    for (let j = 0; j < 4; j++) {
      const ph = ((nowMs / 1400) + j / 4) % 1, m = Math.sin(ph * Math.PI) * BEAM.alpha;
      V2.lerpVectors(BEAM_FROM, BEAM.tip, ph);
      wPush(pw, V2.x, V2.y, V2.z, BEAM.color.r * m, BEAM.color.g * m, BEAM.color.b * m);
    }
    wEnd(G.pulses);
  }
  const showLabel = vis && BEAM.alpha > 0.3 && S.live && !S.preview && fresh && !!f.lock && S.layers.labels;
  G.lockLabel.visible = showLabel;
  if (showLabel) { setLabel(G.lockLabel, f.lock.name); G.lockLabel.position.copy(BEAM.tip); G.lockLabel.material.opacity = Math.min(1, BEAM.alpha * 1.4); }

  // selection ring
  const sel = S.pinned ?? S.hover, so = sel != null ? S.sats.get(sel) : null;
  G.sel.visible = !!so && !so.gone && G.sats.visible;
  if (G.sel.visible) { G.sel.position.copy(so.disp); G.sel.lookAt(camera.position); }
  const gp = G.sel.visible && S.view !== "storm" ? groundPoint(so) : null;
  G.drop.visible = G.dropDot.visible = !!gp;
  if (gp) { setSegment(G.drop, so.disp, gp); G.drop.computeLineDistances(); G.dropDot.position.copy(gp); }

  // storm: slant-path fade samples drawn as beam segments through the rain layer
  if (S.view !== "sky") {
    const lw = wBegin(G.storm), pw = wBegin(G.stormTips);
    for (let i = lowerBound(S.ticks, T - STORM_WINDOW); i < S.ticks.length && S.ticks[i][0] <= T; i++) {
      const r = S.ticks[i], nf = r[5];
      if (nf == null || nf < 0.03 || r[2] == null) continue;     // same threshold as the Rain fade chip
      const age = 1 - (T - r[0]) / STORM_WINDOW, el = Math.max(r[3], 5);
      const len = Math.min(R * 0.98, (RAIN_TOP_KM * KM) / Math.sin(THREE.MathUtils.degToRad(el)));
      azelTo(V3, r[2], el, 1);
      fadeColor(nf, C1).multiplyScalar((0.25 + 0.75 * age) * Math.min(1, 0.35 + nf * 5));
      wPush(lw, V3.x * len * 0.15, V3.y * len * 0.15, V3.z * len * 0.15, C1.r * 0.15, C1.g * 0.15, C1.b * 0.15);
      wPush(lw, V3.x * len, V3.y * len, V3.z * len, C1.r, C1.g, C1.b);
      wPush(pw, V3.x * len, V3.y * len, V3.z * len, C1.r, C1.g, C1.b);
    }
    wEnd(G.storm); wEnd(G.stormTips);
    const cw = wBegin(G.cellFade);     // per-cell dips are noisy single readings: only shown while the beam signal says rain
    if (S.live && S.rainNow && S.cells) for (const c of S.cells) if (c[2] > 0.05) {
      azelTo(V3, c[4], c[5], R * 0.99); fadeColor(c[2], C1); wPush(cw, V3.x, V3.y, V3.z, C1.r, C1.g, C1.b);
    }
    wEnd(G.cellFade);
    const any = (S.live ? S.rainNow : G.stormTips.userData.w.n > 0) ? 1 : 2;
    if (any !== stormShown) { stormShown = any; $("storm-empty").classList.toggle("hidden", any === 1); }
    if (S.meta) buildRadar(S.meta.radar, Math.min(50, Math.max(0, Math.round((nowServer() - T) / 300) * 5)));
  } else if (stormShown) { stormShown = 0; $("storm-empty").classList.add("hidden"); }
}

function renderDish(dt, nowMs) {
  const d = S.frame?.dish;
  if (d && d.az != null) {
    azelTo(V1, d.az, d.el, 1);
    const q = G.plate.userData.q || (G.plate.userData.q = new THREE.Quaternion());
    q.setFromUnitVectors(THREE.Object3D.DEFAULT_UP, V1);
    G.plate.quaternion.slerp(q, 1 - Math.exp(-dt / 0.5));
  }
  const ph = CALM.matches ? 0.4 : (nowMs / 2600) % 1;      // a slow sonar ping around the dish while it's live
  G.ping.visible = S.connected && !S.dishError;
  G.ping.scale.setScalar(2 + ph * 16);
  G.ping.material.opacity = 0.45 * (1 - ph) * (1 - ph);
}

// ---------------------------------------------------------------- HUD: the story card + details
function set(id, text, cls) { const el = $(id); if (!el) return; if (el.textContent !== text) el.textContent = text; el.className = cls || ""; }
function setHTML(id, html) { const el = $(id); if (el && el.innerHTML !== html) el.innerHTML = html; }
function fmtAgo(s) { return s < 90 ? `${s.toFixed(0)} s` : s < 5400 ? `${(s / 60).toFixed(0)} min` : `${(s / 3600).toFixed(1)} h`; }
const median = (a) => { if (!a.length) return null; const s = a.map((x) => x[1]).sort((x, y) => x - y); return s[s.length >> 1]; };
function slotLeft(t) { return 15 - ((((t - 13) % 15) + 15) % 15); }   // next :12/:27/:42/:57 boundary (+1 s map latency)

function updateHud(f) {
  const d = f.dish, L = f.lock;
  // chips
  const sq = median(S.sq);
  const [word, cls] = sq == null ? ["—", ""] : sq >= 0.8 ? ["Strong", "good"] : sq >= 0.5 ? ["Good", "ok"] : sq >= 0.25 ? ["Weak", "warn"] : ["Poor", "bad"];
  const bar = $("sig-bar");
  bar.style.width = `${Math.round((sq ?? 0) * 100)}%`;
  bar.style.background = `var(--${cls === "good" ? "good" : cls === "ok" ? "text" : cls === "warn" ? "amber" : "crimson"})`;
  set("sig-word", sq == null ? "—" : `${word} · ${Math.round(sq * 100)}%`, `chip-word ${cls}`);
  let n = 0; for (const o of S.sats.values()) if (!o.gone) n++;
  set("sats-count", String(n), "chip-big");
  const mf = f.storm.max_fade, base = f.storm.baseline;
  const learning = base.mode === "prior";
  S.rainNow = !learning && mf >= 0.03;      // the smoothed, clear-sky-cell rain signal: the one worth trusting
  const [rw, rc] = learning ? ["Learning", ""] : mf < 0.03 ? ["None", "good"] : mf < 0.1 ? ["Light", "warn"] : ["Heavy", "bad"];
  set("rain-word", rw, `chip-big ${rc}`);
  set("rain-sub", learning ? "after a restart" : "last 10 min", "chip-word");
  setHTML("storm-empty", learning
    ? "<b>Learning your clear sky</b><span>For about 15 minutes after a restart the scanner learns what your signal looks like without rain. Rain detection is still experimental.</span>"
    : window.__skyDemo ? "<b>Clear weather in the demo</b><span>With your own dish, rain crossing its beam shows up here as glowing streaks over the live radar map.</span>"
    : "<b>No rain fade right now</b><span>When rain crosses your dish's beam, it shows up here as glowing streaks over the live radar map. Rain detection is still experimental.</span>");

  // details (the engineer's view)
  set("t-lock", L ? L.name : "none right now", L ? "live" : "");
  set("t-err", L ? `${L.err_deg.toFixed(1)}° off (next best ${L.runner_up_deg?.toFixed(0) ?? "—"}°) · ${L.range_km.toFixed(0)} km away, ${L.el.toFixed(0)}° up` : "—",
      L ? (L.err_deg < 2 ? "good" : L.err_deg < 4 ? "amber" : "crimson") : "");
  set("t-sq", d.signal_quality != null ? `${(d.signal_quality * 100).toFixed(0)}% now · ${sq != null ? (sq * 100).toFixed(0) : "—"}% 10 s median` : "—");
  set("t-gps", `${d.gps_sats ?? "—"} sats${d.gps_valid ? "" : " (invalid)"}`);
  set("t-dish", d.az != null ? `faces ${compass(d.az)} (${d.az.toFixed(0)}°), tilted ${d.el.toFixed(0)}° up` : "—");
  const h = f.handoffs?.length ? f.handoffs[f.handoffs.length - 1] : null;
  set("t-hand", `every 15 s${h ? ` · last one seen ${fmtAgo(f.t - h.t)} ago` : ""}`);
  const smp = f.storm.sample;
  const nowTxt = !smp ? "" : smp.norm_fade != null ? ` · now ${(smp.norm_fade * 100).toFixed(1)}%` : smp.src === "learning" ? " · learning" : " · beam blocked";
  set("t-fade", `${(mf * 100).toFixed(1)}% (10 min)${nowTxt}`, mf > 0.15 ? "crimson" : mf > 0.05 ? "amber" : "");
  set("t-base", `${base.mode === "manual" ? "set by you" : base.mode} · ${(base.global * 100).toFixed(0)}% from ${base.clear_samples.toLocaleString()} clear readings`,
      base.mode === "manual" ? "brand" : "");
  set("t-sats", `${f.map.observed.toLocaleString()} spots${S.blockedPct != null ? ` · ${S.blockedPct}% blocked` : ""}`);
  const ol = $("handoffs");
  ol.replaceChildren(...[...(f.handoffs || [])].reverse().slice(0, 6).map((x) => {
    const li = document.createElement("li");
    li.textContent = `${new Date(x.t * 1000).toLocaleTimeString([], { hour12: false })}  ${x.from_name} → ${x.to_name}`;
    return li;
  }));
}

function story(nowMs) {
  const f = S.frame, age = (nowMs - S.lastMsg) / 1000, t = nowServer();
  if (!S.connected) return ["Offline", "crimson", "Can't reach your dome", "Reconnecting by itself…"];
  if (S.dishError && window.__skyLive) return ["Live demo", "crimson", "The developer's dish is offline", "Its live feed comes back on its own. Leave the demo to pair your own dish."];
  if (S.dishError) return ["Dish", "crimson", "The dish isn't answering", "The server is up, but the dish didn't reply. Check its power and the Ethernet cable."];
  if (!f || age > 5) return ["Waiting", "amber", "Waiting for the dish…", f ? `No update for ${age.toFixed(0)} s.` : "Getting the first reading."];
  if (!S.live) return ["Replay", "amber", `${fmtAgo(Math.max(0, t - S.playhead))} ago`,
    `You're looking back at ${new Date(S.playhead * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Press <b>LIVE</b> to come back.`];
  const next = `<b>${Math.ceil(slotLeft(t))} s</b>`;
  if (f.lock) {
    const smp = f.storm.sample;      // only when the beam's cell is one the map shows as blocked (red), not merely unmapped
    const blocked = smp?.src === "obstructed" && (S.envByCell?.get(smp.cell) ?? 1) <= 0.3;
    const below = belowText(S.sats.get(f.lock.norad_id));
    return ["Tracking now", "live", f.lock.name,
      `Your dish is beaming to this satellite, <b>${Math.round(f.lock.range_km).toLocaleString()} km</b> away to the ${compass(f.lock.az)}.` +
      (below ? ` Right now it's ${esc(below)}.` : "") + ` Next switch in ${next}.` +
      (blocked ? " Your sky map shows trees or roof in that direction." : "")];
  }
  const last = S.lastLock && t - S.lastLock.t < 900 ? S.lastLock : null;
  return ["Your dish", "", "Hopping between satellites",
    `It picks a new one every 15 s · next in ${next}. ` +
    (f.beam ? "The beam shows where it's sweeping; no satellite matched yet."
      : last ? `Last seen on <b>${esc(last.name)}</b>, ${fmtAgo(t - last.t)} ago.` : "The beam appears when the dish sweeps fresh sky.")];
}
let storyAt = 0;
function updateStory(nowMs) {
  if (nowMs - storyAt < 250) return;
  storyAt = nowMs;
  const [k, kc, title, sub] = story(nowMs);
  set("story-kicker", k, `kicker ${kc}`);
  set("story-title", title);
  setHTML("story-sub", sub);
  const dot = $("link-dot"), age = (nowMs - S.lastMsg) / 1000;
  const [dc, lt] = !S.connected ? ["down", "offline"] : S.dishError ? ["down", "dish not answering"]
    : age > 5 ? ["stale", `waiting ${age.toFixed(0)} s`] : ["live", S.live ? (window.__skyLive ? "live" : window.__skyDemo ? "demo" : "live") : "replay"];
  if (dot.className !== `dot ${dc}`) dot.className = `dot ${dc}`;
  set("link-text", lt, "dim");
}

// ---------------------------------------------------------------- beyond Starlink on the dome
// Amazon Kuiper and OneWeb as small coloured dots; the ISS, Tiangong and Hubble labelled.
const OTHER_COL = { kuiper: new THREE.Color("#ff9f43"), oneweb: new THREE.Color("#ff6fa0"), stations: new THREE.Color("#ffffff"), hubble: new THREE.Color("#d9ccff") };
const OTHERS = new Map();
// ---------------------------------------------------------------- the sky later (time slider in Tonight)
// Predicted positions from the Mac (/api/sky_at). The dome shows them instead of the live ones; the beam hides,
// since nobody knows which satellite the dish will pick.
let previewTimer = 0, previewSeq = 0;
function setPreview(min) {
  S.previewMin = min;
  clearTimeout(previewTimer);
  if (!min) { S.preview = null; previewSeq++; laterChip(); return; }
  previewTimer = setTimeout(async () => {
    const seq = ++previewSeq;
    try {
      const d = await (await fetch(`/api/sky_at?t=${Math.round(nowServer() + min * 60)}`, { cache: "no-store" })).json();
      if (seq !== previewSeq || !S.previewMin) return;
      const born = S.preview ? 0 : performance.now();
      S.preview = { t: d.t, dark: d.dark, born, sats: d.sats.map(([id, name, az, el, az2, el2, lit]) => {
        const p = azel(az, el);
        return { id, name, p, dir: azel(az2, el2).sub(p), lit };
      }) };
      updateOthers((d.others || []).map(([norad_id, name, az, el, group, label]) => ({ norad_id, name, label, az, el, group })));
      laterChip();
    } catch (e) { console.warn("sky_at", e); }
  }, S.preview ? 120 : 0);
}
function drawPreview(sw, tl, nowMs) {
  const P = S.preview, a = P.born ? Math.min(1, (nowMs - P.born) / 600) : 1;
  for (const s of P.sats) {
    const b = (s.lit && P.dark ? 1.0 : 0.5) * a;      // sunlit over a dark sky: the ones you could actually see
    if (s.lit && P.dark) wPush(sw, s.p.x, s.p.y, s.p.z, b * 1.15, b, b * 0.6);
    else wPush(sw, s.p.x, s.p.y, s.p.z, b, b, b * 1.05);
    for (let j = 1; j <= 6; j++) {
      const m = 0.3 * Math.pow(0.72, j) * a;
      wPush(tl, s.p.x - s.dir.x * j * 0.06, s.p.y - s.dir.y * j * 0.06, s.p.z - s.dir.z * j * 0.06, m * 0.93, m * 0.96, m);
    }
  }
}
function laterChip() {
  const c = $("later-chip");
  if (!S.preview) { c.classList.add("hidden"); return; }
  const t = new Date(S.preview.t * 1000), lit = S.preview.sats.filter((s) => s.lit).length;
  c.innerHTML = `<b>${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</b> · ${S.preview.dark ? `dark sky, ${lit} in sunlight` : "daylight"} <span class="lc-x">Back to now ✕</span>`;
  c.classList.remove("hidden");
}
$("later-chip").addEventListener("click", () => { setPreview(0); EX.syncLater?.(); });

function updateOthers(list) {
  const seen = new Set();
  for (const s of list) {
    seen.add(s.norad_id);
    let o = OTHERS.get(s.norad_id);
    const p = azel(s.az, s.el);
    if (!o) { o = { disp: p.clone() }; OTHERS.set(s.norad_id, o); }
    Object.assign(o, { p, group: s.group, name: s.label || s.name, az: s.az, el: s.el, range_km: s.range_km, alt_km: s.alt_km, label: s.label });
    if (s.label && !o.sprite) {
      o.sprite = makeLabel(s.label, { color: "#0b0d0f", bg: "rgba(243,245,246,0.92)", px: 11, weight: 700, anchorY: -0.5 });
      scene.add(o.sprite);
    }
  }
  for (const [id, o] of OTHERS) if (!seen.has(id)) {
    if (o.sprite) { scene.remove(o.sprite); LABELS.splice(LABELS.indexOf(o.sprite), 1); o.sprite.material.map?.dispose(); o.sprite.material.dispose(); }
    OTHERS.delete(id);
  }
}
function renderOthers(dt) {
  if (!G.others) { G.others = pointsLayer(400, 3.2, 1); scene.add(G.others); }
  const w = wBegin(G.others), k = 1 - Math.exp(-dt / 1.2);
  for (const o of OTHERS.values()) {
    o.disp.lerp(o.p, k);
    const c = OTHER_COL[o.group] || OTHER_COL.stations, big = o.label ? 1.6 : 0.8;
    wPush(w, o.disp.x, o.disp.y, o.disp.z, c.r * big, c.g * big, c.b * big);
    if (o.sprite) { o.sprite.position.copy(o.disp); o.sprite.visible = G.others.visible; }
  }
  wEnd(G.others);
}
// ---------------------------------------------------------------- aircraft (a USB ADS-B receiver on the Mac, or the optional online feed)
// Each frame lists the planes it hears: where they are and where they'll be in 15 s, so they glide between frames.
const PLANE_COL = { plane: new THREE.Color("#8fb8ff"), mil: new THREE.Color("#ff6a5c"), anon: new THREE.Color("#c9a2ff"), heli: new THREE.Color("#ffd84d") };
const PLANE_LABEL = { plane: ["#07142b", "rgba(143,184,255,0.94)"], mil: ["#2a0603", "rgba(255,120,104,0.94)"], anon: ["#1a0b33", "rgba(201,162,255,0.94)"], heli: ["#2b2000", "rgba(255,216,77,0.95)"] };
const PF = ["hex", "call", "az", "el", "az2", "el2", "dist_km", "alt_ft", "gs_kt", "kind", "cat", "src", "squawk", "track", "vrate_fpm", "ground_km", "heli", "reg", "model", "owner", "why"];
const PLANE_LEAD = 15;
const PLANES = new Map();
const V3b = new THREE.Vector3();
// What to show: everything in range, or one kind (Explore > Above me).
const PLANE_FILTERS = {
  all: ["All in range", () => true],
  above: ["Above me", (o) => o.ground_km <= (S.frame?.planes_rx?.above_km || 5)],
  heli: ["Helicopters", (o) => !!o.heli],
  mil: ["Military", (o) => o.kind === "mil"],
  anon: ["Unidentified", (o) => o.kind === "anon"],
};
S.planeFilter = "all";
const planeShown = (o) => PLANE_FILTERS[S.planeFilter][1](o);
const planeLook = (o) => (o.kind === "plane" && o.heli ? "heli" : o.kind);      // military and unidentified keep their colour
const planeIcon = (o) => (o.heli ? "🚁" : "✈");
function setPlaneFilter(f) {
  S.planeFilter = PLANE_FILTERS[f] ? f : "all";
  if (f !== "all") { S.layers.planes = true; $("chk-planes").checked = true; }
  if (S.pinnedPlane && PLANES.has(S.pinnedPlane) && !planeShown(PLANES.get(S.pinnedPlane))) { S.pinnedPlane = null; tip.classList.add("hidden"); }
  planeLabelAt = 0;
  planeChip();
}
function planeChip() {               // the filter stays on after the panel closes: say so, one tap to undo
  const c = $("plane-chip"), on = S.planeFilter !== "all" && !S.preview;
  c.classList.toggle("hidden", !on);
  if (on) { const n = [...PLANES.values()].filter(planeShown).length, h = `<b>${PLANE_FILTERS[S.planeFilter][0]}</b> ${n} ✕`; if (c.innerHTML !== h) c.innerHTML = h; }
}
$("plane-chip").addEventListener("click", () => { setPlaneFilter("all"); EX.syncAbove?.(); });
function updatePlanes(list, t) {
  const seen = new Set();
  for (const row of list || []) {
    const a = {}; PF.forEach((k, i) => { a[k] = row[i]; });
    a.heli ??= a.cat === "A7" ? 1 : 0; a.ground_km ??= a.dist_km * Math.cos(a.el * Math.PI / 180);      // the demo, or an older server
    seen.add(a.hex);
    const p0 = azel(a.az, a.el), p2 = azel(a.az2, a.el2);
    let o = PLANES.get(a.hex);
    if (!o) { o = { disp: p0.clone(), phase: (parseInt(a.hex.replace(/\W/g, ""), 16) || 7) % 1300 }; PLANES.set(a.hex, o); }
    Object.assign(o, a, { p0, p2, t });
  }
  for (const [hex, o] of PLANES) if (!seen.has(hex)) dropPlane(hex, o);
  planeChip();
}
function dropPlane(hex, o) {
  if (o.sprite) { scene.remove(o.sprite); LABELS.splice(LABELS.indexOf(o.sprite), 1); o.sprite.material.map?.dispose(); o.sprite.material.dispose(); }
  PLANES.delete(hex);
  if (S.pinnedPlane === hex) { S.pinnedPlane = null; tip.classList.add("hidden"); }
}
const planeName = (o) => o.call || o.reg || (o.kind === "anon" ? "Unidentified" : o.hex.toUpperCase());
let planeLabelAt = 0;
function renderPlanes(dt, nowMs) {
  if (!G.planes) { G.planes = pointsLayer(500, 2.7, 1); G.planeTrails = linesLayer(1500); scene.add(G.planes, G.planeTrails); }
  const on = S.layers.planes && S.view !== "storm" && S.live && !S.preview;
  G.planes.visible = G.planeTrails.visible = on;
  const w = wBegin(G.planes), tl = wBegin(G.planeTrails), k = 1 - Math.exp(-dt / 0.6), tnow = nowServer();
  for (const o of PLANES.values()) {
    if (!planeShown(o)) continue;
    const f = Math.max(0, Math.min(1.5, (tnow - o.t) / PLANE_LEAD));
    V3b.copy(o.p2).sub(o.p0).multiplyScalar(f).add(o.p0).setLength(R);
    o.disp.lerp(V3b, k);
    const c = PLANE_COL[planeLook(o)] || PLANE_COL.plane, pin = S.pinnedPlane === o.hex;
    const strobe = !CALM.matches && (nowMs + o.phase) % 1300 < 90 ? 1.9 : 1, b = (pin ? 1.7 : 1.05) * strobe;
    wPush(w, o.disp.x, o.disp.y, o.disp.z, Math.min(1, c.r * b), Math.min(1, c.g * b), Math.min(1, c.b * b));
    // a short fading wake behind it, along its track
    V3b.copy(o.p2).sub(o.p0).multiplyScalar(0.35);
    for (let j = 0; j < 3; j++) {
      const m = 0.55 * Math.pow(0.55, j);
      wPush(tl, o.disp.x - V3b.x * j, o.disp.y - V3b.y * j, o.disp.z - V3b.z * j, c.r * m, c.g * m, c.b * m);
      wPush(tl, o.disp.x - V3b.x * (j + 1), o.disp.y - V3b.y * (j + 1), o.disp.z - V3b.z * (j + 1), c.r * m * 0.5, c.g * m * 0.5, c.b * m * 0.5);
    }
    if (o.sprite) o.sprite.position.copy(o.disp);
  }
  wEnd(G.planes); wEnd(G.planeTrails);
  if (nowMs - planeLabelAt < 500) return;          // name helicopters close by, the 6 highest (and the one you tapped)
  planeLabelAt = nowMs;
  const top = new Set(on && S.layers.labels ? [...PLANES.values()].filter((o) => planeShown(o) && (o.el >= 4 || (o.heli && o.ground_km < 15) || S.planeFilter !== "all"))
    .sort((a, b) => (b.heli && b.ground_km < 15) - (a.heli && a.ground_km < 15) || b.el - a.el).slice(0, 6).map((o) => o.hex) : []);
  if (S.pinnedPlane && on) top.add(S.pinnedPlane);
  for (const o of PLANES.values()) {
    if (top.has(o.hex) && !o.sprite) {
      const [fg, bg] = PLANE_LABEL[planeLook(o)] || PLANE_LABEL.plane;
      o.sprite = makeLabel(`${planeIcon(o)} ${planeName(o)}`, { color: fg, bg, px: 10, weight: 700, anchorY: -0.6 });
      o.sprite.position.copy(o.disp); scene.add(o.sprite);
    }
    if (o.sprite) o.sprite.visible = top.has(o.hex);
  }
  // overlapping names: the tapped one wins, then the highest
  declutter([...PLANES.values()].filter((o) => o.sprite?.visible).sort((a, b) => (b.hex === S.pinnedPlane) - (a.hex === S.pinnedPlane) || b.el - a.el).map((o) => ({ sp: o.sprite })));
}
function pickPlane(ev) {
  if (!G.planes?.visible) return null;
  const r = canvas.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
  let best = null, bd = pickRadius(ev);
  for (const o of PLANES.values()) {
    if (!planeShown(o)) continue;
    V3.copy(o.disp).project(camera);
    if (V3.z > 1) continue;
    const d = Math.hypot((V3.x + 1) / 2 * r.width - x, (1 - V3.y) / 2 * r.height - y);
    if (d < bd) { bd = d; best = o.hex; }
  }
  pickDist = bd;
  return best;
}
const SQUAWK = { 7700: "EMERGENCY (squawking 7700)", 7600: "lost radio (squawking 7600)", 7500: "hijack code (squawking 7500)" };
function planeHTML(o) {
  const tags = [o.kind === "mil" && "MILITARY", o.kind === "anon" && "UNIDENTIFIED", o.heli && "HELICOPTER", o.cat === "B6" && "DRONE"].filter(Boolean);
  const climb = o.vrate_fpm > 300 ? " ↑ climbing" : o.vrate_fpm < -300 ? " ↓ descending" : "";
  const src = { mlat: "Position worked out from receiver timing (it doesn't send one itself).", tisb: "Position relayed from FAA radar: often a plane without ADS-B.",
    uat: "Heard on 978 MHz, the small-plane band." }[o.src];
  const why = o.why === "ladd" ? "Its owner asked flight-tracking sites to hide it." : o.why === "pia" ? "It uses a temporary privacy address, so nobody can look up who it is." :
    o.kind === "anon" ? "It hides its identity (privacy address or no ICAO address), so flight-tracking sites can't name it." :
    o.kind === "mil" ? "A military transponder address." : "";
  const who = [o.model, o.reg && o.reg !== planeName(o) && o.reg, o.owner].filter(Boolean).map(esc).join(" · ");
  return `<b>${planeIcon(o)} ${esc(planeName(o))}</b>${tags.map((t) => ` <span class="tag ptag p-${planeLook(o)}">${t}</span>`).join("")}<br>` +
    (who ? `${who}<br>` : "") +
    `${o.alt_ft.toLocaleString()} ft up${climb} · ${o.dist_km < 10 ? o.dist_km.toFixed(1) : Math.round(o.dist_km)} km away, toward the ${compass(o.az)}<br>` +
    (o.gs_kt ? `${o.gs_kt} knots${o.track != null ? `, heading ${compass(o.track)}` : ""}<br>` : "") +
    (SQUAWK[o.squawk] ? `<span class="tag p-mil">${SQUAWK[o.squawk]}</span><br>` : "") +
    (why ? `<span class="below">${why}</span><br>` : "") + (src ? `<span class="dim">${src}</span>` : "");
}
function showPlaneTip(hex, x, y, touch) {
  const o = PLANES.get(hex);
  if (!o) { tip.classList.add("hidden"); return; }
  placeTip(planeHTML(o), x, y, touch);
}
function planesNote() {
  const rx = S.frame?.planes_rx, el = $("planes-note");
  if (!el) return;
  el.textContent = !rx || rx.state === "none" ? NO_PLANES
    : rx.state === "waiting" || rx.state === "offline" ? planesWait(rx)
    : rx.state === "quiet" ? `Receiver on; no planes with a position in range right now${rx.heard ? ` (${rx.heard} heard)` : ""}.`
    : `${rx.count} in range${rx.demo ? " (demo)" : ""}. Blue: airliners and private planes · red: military · purple: unidentified · yellow: helicopters.${rx.via === "adsb.fi" ? " From adsb.fi." : ""}`;
}
const NO_PLANES = window.__skyDemo ? "The live demo doesn't include aircraft. With your own Sky Dome server, planes and helicopters near you show up here." : "Needs a USB ADS-B receiver plugged into the Mac (about $35), or PLANES_ONLINE=1 in its .env to ask adsb.fi, a free online feed, about your area (rounded to 10 km).";
const planesWait = (rx) => (rx.state === "offline" ? "The online aircraft feed isn't answering right now. Trying again shortly." : "Asking adsb.fi what's around you…");
let geoFlash = 0;
function flashGeo(nowMs) {           // the lesson's "show me": pulse the TV-satellite belt for a few seconds
  if (!G.geo || !geoFlash) return;
  const on = nowMs < geoFlash, k = CALM.matches ? 0.8 : 0.5 + 0.5 * Math.sin(nowMs / 160);
  for (const c of G.geo.children) {
    if (!c.material || c.isSprite) continue;
    c.userData.op0 ??= c.material.opacity;
    c.material.opacity = on ? Math.min(1, c.userData.op0 * (1 + 2.5 * k)) : c.userData.op0;
  }
  if (!on) geoFlash = 0;
}
let toastTimer = 0;
$("storm-empty").addEventListener("click", () => $("storm-empty").classList.add("dismissed"));
$("toast").addEventListener("click", (e) => {
  const el = $("toast"), go = el.dataset.go;
  el.classList.add("hidden"); delete el.dataset.go;
  if (go && !e.target.closest(".tip-x")) EX.open(go);
});
function toast(html, ms = 9000, go = null) {
  const el = $("toast");
  if (go) el.dataset.go = go; else delete el.dataset.go;
  el.innerHTML = html + `<button class="tip-x" aria-label="Close">✕</button>`; el.classList.remove("hidden");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
}
// What lessons and the Learn tab's buttons can do.
function act(name, arg) {
  if (name === "earth") { setCam("earth"); GLOBE.setMode(...String(arg || "shell").split(":")); }
  else if (name === "focus") { setCam("earth"); GLOBE.focus(+arg); }
  else if (name === "launch") { setCam("earth"); GLOBE.focusLaunch(arg); }
  else if (name === "speed") { setCam("earth"); GLOBE.setSpeed(+arg || 600); }
  else if (name === "game") { EX.close(); setCam("orbit"); setView("sky"); GAME.start(); }
  else if (name === "view") { EX.close(); setCam("orbit"); setView(arg); }
  else if (name === "later") setPreview(+arg || 0);
  else if (name === "find") FIND.open();
  else if (name === "red") setRed(!document.documentElement.classList.contains("red"));
  else if (name === "settings") { placeSettings(); $("settings").classList.remove("hidden"); $("gear").classList.add("on"); }
  else if (name === "siri") toast(`Say <b>"Hey Siri, what's my Sky Dome tracking?"</b> or <b>"Hey Siri, when's the next pass in Sky Dome?"</b> Both are in the Shortcuts app too, for your Home Screen or Action button.`, 14000);
  else if (name === "replay") { setCam("orbit"); setView("both"); if (!S.playing) togglePlay(); toast("Replaying the last half hour of your dish. Drag the bar to go further back; <b>LIVE</b> comes back to now.", 9000); }
  else if (name === "planes") {
    setCam("orbit"); setView("sky"); S.layers.planes = true; $("chk-planes").checked = true;
    const rx = S.frame?.planes_rx;
    toast(!rx || rx.state === "none" ? `<b>No aircraft yet.</b> ${NO_PLANES}` : rx.state === "waiting" || rx.state === "offline" ? planesWait(rx)
      : `<b>${rx.count} airplanes</b> in range. Blue: airliners and private planes · red: military · purple: unidentified · yellow: helicopters. Tap one for its altitude and speed.`, 11000);
  }
  else if (name === "tab") EX.open(arg);
  else if (name === "geo") {
    EX.close(); setCam("orbit"); setView("sky"); S.layers.geo = true; $("chk-geo").checked = true;
    geoFlash = performance.now() + 5000;
    toast("<b>The pale yellow dashed arc</b> is where TV satellites hang, 35,786 km up over the equator. Your dish keeps its beam well away from it, so in the northern half of the world it mostly looks north.");
  } else if (name === "slot") {
    EX.close(); setCam("orbit"); setView("sky");
    const t = nowServer(), at = new Date((t + slotLeft(t)) * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
    toast(`Watch the green beam: the next switch is at <b>${at}</b>, then every 15 seconds (:12, :27, :42 and :57 past each minute). When a satellite slides low, the network hands your dish to a better one.`, 16000);
  }
}

// ---------------------------------------------------------------- timeline
const slider = $("tl-slider");
function range() { const now = nowServer(); const t0 = Math.max(now - 6 * 3600, S.ticks.length ? S.ticks[0][0] : now - 600); return [t0, now]; }
function goLive() { S.live = true; S.playing = false; $("tl-live").classList.add("on"); $("tl-play").textContent = "▶"; slider.value = 1000; }
function scrubTo(t) { S.live = false; S.playhead = t; $("tl-live").classList.remove("on"); }
slider.addEventListener("input", () => { const [a, b] = range(); scrubTo(a + (b - a) * slider.value / 1000); });
$("tl-live").addEventListener("click", goLive);
$("tl-play").addEventListener("click", togglePlay);
function togglePlay() {
  if (S.live) { const [a, b] = range(); scrubTo(Math.max(a, b - 1800)); }
  S.playing = !S.playing;
  $("tl-play").textContent = S.playing ? "❚❚" : "▶";
}
document.querySelectorAll("#tl-speeds button").forEach((b) => b.addEventListener("click", () => {
  S.speed = +b.dataset.s;
  document.querySelectorAll("#tl-speeds button").forEach((x) => x.classList.toggle("on", x === b));
}));
function stepTimeline(dt) {
  const [a, b] = range();
  if (!S.live && S.playing) {
    S.playhead += dt * S.speed;
    if (S.playhead >= b - 1) goLive();
  }
  if (!S.live) {
    slider.value = Math.round(1000 * (S.playhead - a) / Math.max(1, b - a));
    set("tl-time", `−${fmtAgo(b - S.playhead)}  ${new Date(S.playhead * 1000).toLocaleTimeString([], { hour12: false })}`, "mono");
  } else set("tl-time", "", "mono");
}

// ---------------------------------------------------------------- interaction
const tip = $("tooltip");
// Finger-sized radius on touch.
let pickDist = 0;
// the nearest thing under a tap: a satellite or an airplane
function pickAny(ev) {
  const sat = pickSat(ev), ds = pickDist, plane = pickPlane(ev), dp = pickDist;
  return sat != null && (plane == null || ds <= dp) ? { sat } : { plane };
}
const pickRadius = (ev) => (ev.pointerType === "touch" ? 30 : 16);
function pickSat(ev) {      // nearest satellite on screen
  if (!G.sats.visible) return null;
  const r = canvas.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
  let best = null, bd = pickRadius(ev);
  for (const o of satList) {
    V3.copy(o.disp).project(camera);
    if (V3.z > 1) continue;
    const d = Math.hypot((V3.x + 1) / 2 * r.width - x, (1 - V3.y) / 2 * r.height - y);
    if (d < bd) { bd = d; best = o.norad_id; }
  }
  pickDist = bd;
  return best;
}
// "over Andros, Bahamas" for the story card; null when the frame has no ground point (old replays)
function belowText(s) {
  if (!s || s.sub_lat == null) return null;
  const g = groundName(s.sub_lat, s.sub_lon);
  return g && (g.startsWith("over") ? g : `above a spot ${g}`);
}
function groundPoint(s) {           // the floor-map spot right below a satellite
  if (!s || s.sub_lat == null || !S.meta) return null;
  const { km, az } = bearingKm(S.meta.lat, S.meta.lon, s.sub_lat, s.sub_lon);
  const p = azel(az, 0, R * floorFrac(km)); p.y = 0.15;
  return p;
}
// Places on the ground: a small map under the dome (true directions; distance squeezed so a satellite
// sits right above the spot it's over), so you can tell which way Orlando, Nassau or Havana is.
function buildPlaces(meta) {
  if (G.places || meta?.lat == null) return;
  G.places = new THREE.Group(); scene.add(G.places);
  const dots = [];
  for (const p of PLACES) {
    const { km, az } = bearingKm(meta.lat, meta.lon, p.lat, p.lon);
    if (km < 25 || km > 1100) continue;               // your own town is "You"
    const pos = azel(az, 0, R * floorFrac(km)); pos.y = 0.12;
    const water = p.kind === "w";
    if (!water) dots.push(pos.x, pos.y, pos.z);
    if (!p.major) continue;
    const l = makeLabel(p.name.replace(/^the /, ""), water ? { color: "#7d858c", px: 10, weight: 500 }
      : { color: "#a6acb2", px: 10, weight: 600, anchorY: -0.35 });
    l.position.copy(pos); G.places.add(l);
    // when labels collide, keep the bigger place (water names give way first)
    PLACE_LABELS.push({ sp: l, pri: labelPriority(p) });
  }
  PLACE_LABELS.sort((a, b) => b.pri - a.pri);
  const c = document.createElement("canvas"); c.width = c.height = 32;
  { const x = c.getContext("2d"); x.fillStyle = "#fff"; x.beginPath(); x.arc(16, 16, 13, 0, Math.PI * 2); x.fill(); }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(dots, 3));
  G.places.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0x8d949b, size: 1.8 * pixelRatio, sizeAttenuation: false,
    map: new THREE.CanvasTexture(c), alphaTest: 0.4, transparent: true, opacity: 0.8, depthWrite: false })));
}
const PLACE_LABELS = [];
let declutterAt = 0;
function declutterPlaces(nowMs) {     // hide floor labels that would sit on top of a more important one
  if (!G.places?.visible || nowMs - declutterAt < 250) return;
  declutterAt = nowMs;
  declutter(PLACE_LABELS);
}
function declutter(list) {            // list sorted most important first: [{ sp, pri }]
  const boxes = [], w2 = innerWidth / 2, h2 = innerHeight / 2;
  for (const { sp } of list) {
    V3.copy(sp.position).project(camera);
    const u = sp.userData, x = (V3.x + 1) * w2, y = (1 - V3.y) * h2;
    const b = [x - u.w / 2 - 3, y - u.h * (1 - sp.center.y) - 2, x + u.w / 2 + 3, y + u.h * sp.center.y + 2];
    const ok = V3.z < 1 && !boxes.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
    sp.visible = ok;
    if (ok) boxes.push(b);
  }
}
function showTip(id, x, y, touch) {
  const s = S.sats.get(id);
  if (!s || s.gone) { tip.classList.add("hidden"); return; }
  const locked = S.frame?.lock?.norad_id === id;
  tip.innerHTML = `<b>${esc(s.name)}</b><br>${s.el.toFixed(0)}° above the horizon, toward the ${compass(s.az)}<br>` +
    `${Math.round(s.range_km).toLocaleString()} km away · ${Math.round(s.alt_km)} km up` +
    (belowText(s) ? `<br><span class="below">Right below it: ${esc(groundName(s.sub_lat, s.sub_lon))}</span>` : "") +
    (locked ? `<br><span class="tag">YOUR DISH IS ON THIS ONE</span>` : "");
  placeTip(tip.innerHTML, x, y, touch);
}
function placeTip(html, x, y, touch) {
  tip.innerHTML = html + (touch ? `<button class="tip-x" aria-label="Close">✕</button>` : "");
  tip.classList.toggle("pinned", !!touch);
  tip.classList.remove("hidden");
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = `${Math.max(8, Math.min(x - (touch ? w / 2 : -14), innerWidth - w - 8))}px`;
  tip.style.top = `${Math.max(8, touch ? y - h - 26 : y + 14)}px`;
}
let down = null;
canvas.addEventListener("pointerdown", (ev) => { down = { x: ev.clientX, y: ev.clientY, t: performance.now() }; lastInteract = performance.now(); });
canvas.addEventListener("wheel", () => { lastInteract = performance.now(); }, { passive: true });
canvas.addEventListener("pointermove", (ev) => {
  if (ev.pointerType !== "mouse" || S.pinned != null || GLOBE.on) return;
  const any = pickAny(ev);
  S.hover = any.sat ?? null;
  const ph = S.pinnedPlane == null ? any.plane ?? null : null;
  if (S.hover != null) showTip(S.hover, ev.clientX, ev.clientY, false);
  else if (ph) showPlaneTip(ph, ev.clientX, ev.clientY, false);
  else if (S.pinnedPlane == null) tip.classList.add("hidden");
});
canvas.addEventListener("pointerup", (ev) => {
  lastInteract = performance.now();
  if (GLOBE.on) return;
  if (!down || Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 8 || performance.now() - down.t > 450) return;
  if (closePopups()) return;          // a tap on the dome first puts away whatever is open
  const touch = ev.pointerType !== "mouse", hadCard = !tip.classList.contains("hidden");
  if (touch && hadCard && !document.documentElement.classList.contains("gaming")) { closeTip(); haptic("switch"); return; }   // on a phone, a tap on the dome first puts the card down
  const { sat: id = null, plane: ph = null } = pickAny(ev);
  GAME.tap(id);
  S.pinned = id; S.pinnedPlane = ph; S.hover = null;
  if (id != null) showTip(id, ev.clientX, ev.clientY, touch);
  else if (ph) showPlaneTip(ph, ev.clientX, ev.clientY, touch);
  else tip.classList.add("hidden");
});
function closeTip() { S.pinned = null; S.pinnedPlane = null; tip.classList.add("hidden"); }
tip.addEventListener("click", closeTip);              // tap the card (or its ✕) to put it down
function closePopups() {
  let any = false;
  if (!$("settings").classList.contains("hidden")) { $("settings").classList.add("hidden"); $("gear").classList.remove("on"); any = true; }
  if (!$("find").classList.contains("hidden")) { FIND.close(); any = true; }
  return any;
}

function placeSettings() {
  const top = $("hud-left").getBoundingClientRect().bottom + 8;
  $("settings").style.top = `${top}px`;
}
// What you picked last time (view, camera, layers, the story card folded): kept on this device only.
function loadPrefs() { try { return JSON.parse(localStorage.getItem("skydome.prefs")) || {}; } catch { return {}; } }
let prefsReady = false;      // don't save the defaults applied while starting up
function savePrefs(patch) {
  if (!prefsReady) return;
  try { localStorage.setItem("skydome.prefs", JSON.stringify({ ...loadPrefs(), ...patch })); } catch { /* private mode */ }
}
// A light tap from the iPhone app (1.1+: it says so in __skyApp). Only while the page is on screen.
function haptic(style) {
  if (!window.__skyApp?.haptics || document.visibilityState !== "visible" || loadPrefs().haptics === false) return;
  window.webkit?.messageHandlers?.skydome?.postMessage({ type: "haptic", style });
}
window.__skyHaptic = haptic;           // explore.js: a pass you picked is starting
if (window.__skyApp?.haptics) {
  $("haptic-row").classList.remove("hidden");
  $("chk-haptic").checked = loadPrefs().haptics !== false;
  $("chk-haptic").addEventListener("change", (e) => { savePrefs({ haptics: e.target.checked }); if (e.target.checked) haptic("switch"); });
}
// Night vision keeps only the red in each colour. Copper has far more of it than the blues this mode was tuned
// for, so the glass, rim and ground go back to those dim tones while it's on.
function redScene(on) {
  const u = G.shell.material.uniforms;
  u.glass.value.set(on ? "#3a86c8" : "#7f868d"); u.rim.value.set(on ? "#000000" : "#e0935a");
  COL.horizon.set(on ? "#0b1728" : "#101316");
  G.rim.material.color.set(on ? 0x9cc4e4 : 0xe0935a); G.rim.material.opacity = on ? 0.55 : 0.42;
  G.pad.material.color.setScalar(on ? 0.06 : 1);
  const g = G.ground.material.uniforms, s = G.sky.material.uniforms;
  g.cRing.value.set(on ? 0.05 : 0.085, 0.088, 0.092); g.cPool.value.set(on ? 0.012 : 0.018, 0.019, 0.02);
  g.cNear.value.set(on ? "#0a121d" : "#0b0d0f"); s.cTop.value.set(on ? "#01030a" : "#020303"); s.cLow.value.set(on ? "#05080f" : "#060708");
  COL.dim.set(on ? "#2a3a4c" : "#33383d");
}
function setRed(on, save = true) {
  redScene(on);
  document.documentElement.classList.toggle("red", on);
  $("chk-red").checked = on;
  const meta = document.querySelector('meta[name="theme-color"]'); if (meta) meta.content = on ? "#000000" : "#060708";
  if (window.__skyApp?.redCamera) window.webkit?.messageHandlers?.skydome?.postMessage({ type: "red", on });   // tint Sky Finder's camera too
  if (save) savePrefs({ red: on });
}
$("chk-red").addEventListener("change", (e) => setRed(e.target.checked));
function restorePrefs() {
  const p = loadPrefs();
  if (!p.seenAll && !window.__skyEmbed) setTimeout(() => {          // once per device: where everything lives
    if (EX.exploring || !$("toast").classList.contains("hidden")) return;
    toast("<b>New:</b> airplanes, Find, Sky later, night vision and more. Tap here (or <b>✦ Explore → All</b>) to see everything Sky Dome can do.", 12000, "all");
    savePrefs({ seenAll: true });
  }, 6000);
  if (p.red) setRed(true, false);
  else if (window.__skyApp?.redCamera) window.webkit?.messageHandlers?.skydome?.postMessage({ type: "red", on: false });   // a page from before may have left it on
  for (const [id, key] of LAYER_BOXES) if (typeof p.layers?.[key] === "boolean") { S.layers[key] = p.layers[key]; $(id).checked = p.layers[key]; }
  if (["sky", "storm", "fusion"].includes(p.view)) setView(p.view);
  if (CAM_NAMES[p.cam] && p.cam !== "orbit") { markCam(p.cam); camName = p.cam; camera.position.copy(CAMS[p.cam].pos).multiplyScalar(camScale()); controls.target.copy(CAMS[p.cam].target); }
  if (innerWidth <= 700 && p.storyMini) storyMini(true, false);
  prefsReady = true;
}
function toggleIntro(show) {
  $("intro").classList.toggle("hidden", !show);
  if (!show) try { localStorage.setItem("skydome.introSeen", "1"); } catch { /* private mode */ }
}
document.querySelectorAll("#views [data-view]").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
document.querySelectorAll("[data-cam]").forEach((b) => b.addEventListener("click", () => setCam(b.dataset.cam)));
$("cam-btn").addEventListener("click", (e) => { e.stopPropagation(); camMenu($("cams").classList.contains("hidden")); });
document.addEventListener("pointerdown", (e) => { if (!$("cams").contains(e.target) && e.target !== $("cam-btn") && !$("cam-btn").contains(e.target)) camMenu(false); });

// ---- the story card folds down to one line on phones, so the dome gets the screen
function storyMini(mini, save = true) {
  $("story").classList.toggle("mini", mini);
  $("story-grip").setAttribute("aria-expanded", String(!mini));
  $("story-grip").setAttribute("aria-label", mini ? "Show more" : "Show less");
  if (save) savePrefs({ storyMini: mini });
}
$("story-grip").addEventListener("click", () => storyMini(!$("story").classList.contains("mini")));
{
  let y0 = null;
  $("story").addEventListener("pointerdown", (e) => { if (innerWidth <= 700 && !e.target.closest("#details, button:not(#story-grip)")) y0 = e.clientY; });
  $("story").addEventListener("pointerup", (e) => {
    if (y0 == null) return;
    const dy = e.clientY - y0; y0 = null;
    if (Math.abs(dy) > 28) storyMini(dy > 0);
  });
  $("story").addEventListener("pointercancel", () => { y0 = null; });
}
$("gear").addEventListener("click", () => { placeSettings(); $("settings").classList.toggle("hidden"); $("gear").classList.toggle("on"); });
$("help").addEventListener("click", () => toggleIntro($("intro").classList.contains("hidden")));
$("intro-ok").addEventListener("click", () => toggleIntro(false));
$("details-toggle").addEventListener("click", () => {
  const open = $("details").classList.toggle("hidden") === false;
  $("details-toggle").setAttribute("aria-expanded", String(open));
  try { localStorage.setItem("skydome.details", open ? "1" : "0"); } catch { /* private mode */ }
});
window.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
  if (e.key === "1") setView("sky");
  else if (e.key === "2") setView("storm");
  else if (e.key === "3") setView("fusion");
  else if (e.key === "4") setCam(GLOBE.on ? "orbit" : "earth");
  else if (e.code === "Space" && S.view !== "sky") { e.preventDefault(); togglePlay(); }
  else if (e.key === "l" || e.key === "L") goLive();
  else if (e.key === "?") toggleIntro($("intro").classList.contains("hidden"));
  else if (e.key === "e" || e.key === "E") EX.toggle();
  else if (e.key === "n" || e.key === "N") setRed(!document.documentElement.classList.contains("red"));
  else if (e.key === "f" || e.key === "F" || e.key === "/") { e.preventDefault(); FIND.toggle(); }
  else if (e.key === "Escape") { closeTip(); $("toast").classList.add("hidden"); toggleIntro(false); if (EX.exploring) EX.close(); FIND.close(); }
});
$("btn-calibrate").addEventListener("click", async () => {
  if (!confirm("Snapshot the current signal levels as the clear-sky baseline? Do this only in clear weather.")) return;
  const r = await (await fetch("/api/calibrate", { method: "POST" })).json();
  $("calib-note").textContent = `Baseline saved (${r.baseline.samples} samples, reference ${(r.baseline.global * 100).toFixed(0)}%).`;
});
async function postFrame(save) {
  const body = { rot: +$("sel-rot").value, flip: $("chk-flip").checked, save };
  const r = await (await fetch("/api/frame", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
  $("frame-note").textContent = `${r.transform}${r.saved ? " · saved" : " · applied (not saved)"}`;
  S.events = []; setTimeout(loadSkymap, 1500);
}
$("btn-frame-apply").addEventListener("click", () => postFrame(false));
$("btn-frame-save").addEventListener("click", () => postFrame(true));
const LAYER_BOXES = [["chk-geo", "geo"], ["chk-obs", "obs"], ["chk-cov", "cov"], ["chk-labels", "labels"], ["chk-spin", "spin"], ["chk-places", "places"], ["chk-others", "others"], ["chk-planes", "planes"]];
for (const [id, key] of LAYER_BOXES) {
  $(id).addEventListener("change", (e) => { S.layers[key] = e.target.checked; savePrefs({ layers: { ...(loadPrefs().layers || {}), [key]: e.target.checked } }); });
}

// ---------------------------------------------------------------- frame timing (shown in Details)
const PERF = { gaps: new Float32Array(240), i: 0, n: 0, at: 0, slow: 0 };
function trackPerf(gapMs, nowMs) {
  if (document.hidden || gapMs > 1000) return;
  PERF.gaps[PERF.i] = gapMs; PERF.i = (PERF.i + 1) % PERF.gaps.length; PERF.n = Math.min(PERF.n + 1, PERF.gaps.length);
  if (nowMs - PERF.at < 1000 || PERF.n < 30) return;
  PERF.at = nowMs;
  const a = Array.from(PERF.gaps.subarray(0, PERF.n)).sort((x, y) => x - y);
  const avg = a.reduce((s, x) => s + x, 0) / a.length, p95 = a[Math.floor(a.length * 0.95)];
  // Drop the pixel density once if the device keeps missing frames badly.
  PERF.slow = p95 > 34 ? PERF.slow + 1 : 0;
  if (PERF.slow >= 4 && pixelRatio > 1.5) { pixelRatio = 1.5; renderer.setPixelRatio(pixelRatio); resize(); PERF.slow = 0; }
  set("t-perf", `${Math.round(1000 / avg)} fps · p95 ${p95.toFixed(0)} ms · ${pixelRatio}× pixels`, p95 > 34 ? "amber" : "");
}

// ---------------------------------------------------------------- main loop
function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
  viewShift = -1; applyViewOffset();
  const fit = camScale();
  // rotated, or a panel opened: keep the same framing by scaling the camera's distance with the fit
  if (camFit && !EX?.ar && Math.abs(fit / camFit - 1) > 0.02) camera.position.sub(controls.target).multiplyScalar(fit / camFit).add(controls.target);
  camFit = fit;
  controls.maxDistance = 600 * fit;
  for (const m of FAT) m.resolution.set(w, h);
  for (const l of LABELS) scaleLabel(l);
  GLOBE?.resize();
  if (G.stars) G.stars.material.size = 1.4 * pixelRatio;
}
// On wide screens the story card sits on the right: centre the dome in the space left of it.
let viewShift = -1, viewLift = 0, viewFree = 0;
function applyViewOffset() {
  const w = innerWidth, h = innerHeight;
  if (EX?.ar) { camera.clearViewOffset(); viewShift = 0; lastLift = null; return; }   // lastLift null: re-fit (no glide) on the way out     // Sky Finder fills the screen like the camera
  // centre the dome in the space the side panels leave: story card on the right, Explore on the left
  const right = $("story").offsetWidth ? Math.min($("story").offsetWidth + 24, w * 0.4) : 0;
  let left = EX?.exploring ? Math.min($("explore").offsetWidth + 24, w * 0.5) : 0;
  if (w - right - left < 0.9 * h) left = 0;     // no room beside Explore: let it overlap rather than shrink the dome
  const shift = w > 700 ? Math.round((right - left) / 2) : 0;
  viewFree = w > 700 ? w - right - left : w;
  // Phones: centre the dome in the space between the top bar and the card (or the Explore sheet) at the bottom.
  let lift = 0;
  if (w <= 700) {
    const top = $("hud-left").getBoundingClientRect().bottom;
    const sheet = EX?.exploring ? $("explore") : $("story");
    const bottom = sheet.offsetHeight && getComputedStyle(sheet).display !== "none" ? h - sheet.getBoundingClientRect().top : 0;
    lift = Math.round((Math.min(bottom, h * 0.6) - top) / 2);
  }
  liftGoal = lift;
  if (lastLift === null || Math.abs(lift - viewLift) > h * 0.25) viewLift = lift;     // first fit, rotation, a sheet opening: jump
  if (shift === viewShift && viewLift === lastLift) return;
  viewShift = shift; setOffset();
}
// The story card grows and shrinks a line as its sentence changes: glide the dome instead of jumping it.
let liftGoal = 0, lastLift = null;
function setOffset() {
  lastLift = viewLift;
  const w = innerWidth, h = innerHeight;
  if (viewShift || viewLift) camera.setViewOffset(w, h, viewShift, viewLift, w, h); else camera.clearViewOffset();
}
function easeLift(dt) {
  if (EX?.ar) return;
  if (CALM.matches || Math.abs(liftGoal - viewLift) < 0.5) { if (viewLift !== liftGoal) { viewLift = liftGoal; setOffset(); } return; }
  viewLift += (liftGoal - viewLift) * (1 - Math.exp(-dt / 0.35));
  setOffset();
}
addEventListener("resize", resize);
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--story-h", `${$("story").offsetHeight}px`);
  viewShift = -1; applyViewOffset();
}).observe($("story"));
new ResizeObserver(() => { viewShift = -1; applyViewOffset(); }).observe($("explore"));
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--hud-b", `${Math.round($("hud-left").getBoundingClientRect().bottom)}px`);
  viewShift = -1; applyViewOffset();
}).observe($("hud-left"));

let lastMs = performance.now();
function frameOnce(nowMs) {
  const gap = nowMs - lastMs, dt = Math.min(0.1, Math.max(0, gap / 1000));
  lastMs = nowMs;
  trackPerf(gap, nowMs);
  if (GLOBE.on && !EX.ar) { GLOBE.frame(dt, nowMs); updateStory(nowMs); return; }
  if (!EX.ar) stepCam();
  stepTimeline(dt);
  applyVisibility();
  renderDynamic(dt, nowMs);
  renderOthers(dt);
  renderPlanes(dt, nowMs);
  flashGeo(nowMs);
  GAME.frame();
  declutterPlaces(nowMs);
  renderDish(dt, nowMs);
  EX.frame(dt, nowMs);
  easeLift(dt);
  updateStory(nowMs);
  if (!EX.ar) {
    controls.autoRotate = S.layers.spin && !CALM.matches && camName === "orbit" && !camAnim && S.pinned == null && !EX.exploring && nowMs - lastInteract > 12000;
    controls.update(dt);
  }
  const dist = camera.position.length();
  scene.fog.near = dist + 250; scene.fog.far = dist + 1400;
  G.skybox.position.copy(camera.position);
  renderer.render(scene, camera);
}
// Draw only while someone can see it: browsers stop animation frames in a hidden tab, but not in an iframe
// that's scrolled out of view, so watch for that too. window.__skyPaused also holds the demo's own clock.
let raf = 0, onScreen = true;
function loop(now) { frameOnce(now); raf = requestAnimationFrame(loop); }
function runOrPause() {
  const go = onScreen && !document.hidden;
  window.__skyPaused = !go;
  if (go && !raf) { lastMs = performance.now(); dispatchEvent(new Event("skydome:resume")); raf = requestAnimationFrame(loop); }
  else if (!go && raf) { cancelAnimationFrame(raf); raf = 0; }
}
document.addEventListener("visibilitychange", runOrPause);
if (window.self !== window.top) new IntersectionObserver((es) => { onScreen = es[es.length - 1].isIntersecting; runOrPause(); }).observe(canvas);


buildStatic();
EX = initExplore({ PLANES, PLANE_FILTERS, setPlaneFilter, planeName, planeIcon, planeLook, pinPlane, planesWait, NO_PLANES, setCam, THREE, S, G, scene, camera, controls, renderer, R, azel, fatLine, makeLabel, setLabel, pointsLayer,
  wBegin, wPush, wEnd, $, esc, compass, FAT, LABELS, DISH_TOP, BEAM_FROM, setView, scaleLabel, declutter, act: (n, a) => act(n, a) });
GAME = initGame({ S, $, esc, now: nowServer, slotLeft, compass });
GLOBE = initGlobe({ THREE, OrbitControls, renderer, canvas, S, $, esc, compass, now: nowServer, onClose: () => setCam("orbit") });
$("explore-btn").addEventListener("click", () => { if (GLOBE.on) setCam("orbit"); FIND.close(); });
function pinPlane(hex) {
  const o = PLANES.get(hex);
  if (!o) return;
  if (S.view === "storm") setView("sky");
  if (!S.layers.planes) { S.layers.planes = true; $("chk-planes").checked = true; }
  const v = o.disp.clone().project(camera);
  S.pinned = null; S.pinnedPlane = hex; S.hover = null;
  showPlaneTip(hex, (v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight, true);
}
FIND = initFind({ S, $, esc, compass, GLOBE, OTHERS, PLANES, setCam,
  pinPlane: (hex) => { const o = PLANES.get(hex); if (o && !planeShown(o)) setPlaneFilter("all"); pinPlane(hex); },
  pinSat: (id) => {         // pick a satellite on the dome as if it had been tapped
    const o = S.sats.get(id);
    if (!o) return;
    if (S.view === "storm") setView("sky");
    const v = o.disp.clone().project(camera);
    S.pinned = id; S.hover = null;
    showTip(id, (v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight, true);
  },
  closeOthers: () => { if (EX.exploring) EX.close(); camMenu(false); $("settings").classList.add("hidden"); $("gear").classList.remove("on"); toggleIntro(false); } });
window.__sky = { S, G, camera, THREE, EX, GLOBE, GAME, PLANES, frameOnce: () => frameOnce(performance.now()) };   // debug handle
resize();
camera.position.copy(CAMS.orbit.pos).multiplyScalar(camScale()); camFit = camScale();
setView("sky");
restorePrefs();
try {
  if (!localStorage.getItem("skydome.introSeen") && !window.__skyEmbed) toggleIntro(true);
  if (localStorage.getItem("skydome.details") === "1") { $("details").classList.remove("hidden"); $("details-toggle").setAttribute("aria-expanded", "true"); }
} catch { /* private mode */ }
connect();
loadMeta().catch(console.error);
loadHistory().catch(console.error);
loadSkymap();
setInterval(() => { if (!window.__skyPaused) loadSkymap(); }, 30000);
runOrPause();

// Inside another page (?embed=1): scrolling past must scroll that page. Vertical swipes go to it, sideways ones
// turn the dome; the wheel zooms only after a click on the dome, until the pointer leaves.
if (window.__skyEmbed && window.self !== window.top) {
  canvas.style.touchAction = "pan-y";
  const zoom = (on) => { controls.enableZoom = on; GLOBE.zoomable(on); };
  zoom(false);
  canvas.addEventListener("pointerdown", () => zoom(true));
  document.documentElement.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") zoom(false); });
}

// ---- iPhone pairing (only on this Mac: the tailnet listener never serves /api/pair) ----
if (["127.0.0.1", "localhost"].includes(location.hostname) && !window.__skyDemo) {
  $("pair-section").classList.remove("hidden");
  let pairLink = null;
  $("btn-pair").onclick = async () => {
    const r = await fetch("/api/pair", { cache: "no-store" });
    const d = await r.json();
    if (!d.ok) { $("pair-qr").textContent = d.detail || "pairing unavailable"; $("pair-box").classList.remove("hidden"); return; }
    pairLink = d.link;
    $("pair-qr").innerHTML = d.qr_svg;
    $("pair-box").classList.remove("hidden");
  };
  $("btn-pair-copy").onclick = async () => { if (pairLink) await navigator.clipboard.writeText(pairLink); };
  $("btn-pair-hide").onclick = () => { $("pair-qr").innerHTML = ""; pairLink = null; $("pair-box").classList.add("hidden"); };
}
