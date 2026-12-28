// Sky Dome live-demo relay. The Mac (backend/relay.py) PUTs a tiny public feed with a write key;
// the app's demo GETs it. Nothing here can reach the Mac or the dish: it only stores what it was sent.
//   PUT /v1/live       small JSON (area rounded to ~10 km, online, signal, satellite on, last switches)
//   PUT /v1/elements   gzip JSON, the public constellation elements (every few hours)
//   GET /v1/live, GET /v1/elements
//   POST /v1/feedback  public: a bug report or idea from the app (size-capped, rate-limited, no IPs kept)
//   GET /v1/feedback, DELETE /v1/feedback?upto=ID   the Mac collects feedback with the write key, then clears it
import { DurableObject } from "cloudflare:workers";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Max-Age": "86400" };
const MAX_LIVE = 4096, MAX_ELEMENTS = 1.8 * 1024 * 1024;
const FB = { maxBody: 8192, maxText: 2000, perHour: 5, perDay: 15, globalPerDay: 300, maxStored: 500 };
const KINDS = new Set(["bug", "idea", "other"]);
const APP_KEYS = ["version", "build", "ios", "model", "mode"];

// Feedback text from strangers: keep it plain. Drop control characters except newline and tab.
const clean = (t) => String(t).replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, "").trim();

function parseFeedback(text) {
  let b;
  try { b = JSON.parse(text); } catch { return { error: "bad json" }; }
  if (!b || typeof b !== "object" || b.v !== 1) return { error: "bad version" };
  if (!KINDS.has(b.kind)) return { error: "bad kind" };
  const body = clean(b.text ?? "");
  if (!body || body.length > FB.maxText) return { error: "text must be 1 to 2000 characters" };
  let email = null;
  if (b.email != null && String(b.email).trim() !== "") {
    email = clean(b.email);
    if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "bad email" };
  }
  const app = {};
  if (b.app && typeof b.app === "object")
    for (const k of APP_KEYS) if (b.app[k] != null) app[k] = clean(b.app[k]).replace(/[^A-Za-z0-9 ._,()+-]/g, "").slice(0, 40);
  return { item: { kind: b.kind, text: body, email, app } };
}

export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.live = null;
    ctx.blockConcurrencyWhile(async () => { this.live = (await ctx.storage.get("live")) ?? null; });
  }
  async putLive(text) {
    this.live = { text, at: Date.now() };
    await this.ctx.storage.put("live", this.live);
  }
  getLive() { return this.live; }
  async putElements(bytes) { await this.ctx.storage.put("elements", { bytes, at: Date.now() }); }
  async getElements() { return (await this.ctx.storage.get("elements")) ?? null; }

  // who = a salted hash of the sender's address (never the address). Returns "ok" or why it was refused.
  async addFeedback(item, who) {
    const st = this.ctx.storage, now = Date.now(), hour = Math.floor(now / 3600e3), day = Math.floor(now / 86400e3);
    const rl = (await st.get("rl")) ?? {};
    for (const k of Object.keys(rl)) if (+k.split(":").pop() < hour - 24) delete rl[k];   // forget after a day
    const hourKey = `${who}:${hour}`;
    const dayCount = Object.entries(rl).filter(([k]) => k.startsWith(who + ":")).reduce((n, [, v]) => n + v, 0);
    if ((rl[hourKey] ?? 0) >= FB.perHour || dayCount >= FB.perDay) return "slow down";
    const g = (await st.get("fbday")) ?? { day, n: 0 };
    if (g.day !== day) { g.day = day; g.n = 0; }
    if (g.n >= FB.globalPerDay) return "busy";
    const stored = (await st.get("fbcount")) ?? 0;
    if (stored >= FB.maxStored) return "busy";
    const id = `${String(now).padStart(14, "0")}-${crypto.randomUUID().slice(0, 8)}`;
    rl[hourKey] = (rl[hourKey] ?? 0) + 1; g.n += 1;
    await st.put({ ["fb:" + id]: { id, at: now, ...item }, rl, fbday: g, fbcount: stored + 1 });
    return "ok";
  }
  async listFeedback() {
    return [...(await this.ctx.storage.list({ prefix: "fb:", limit: 100 })).values()];
  }
  async clearFeedback(upto) {
    const keys = [...(await this.ctx.storage.list({ prefix: "fb:" })).keys()].filter((k) => k.slice(3) <= upto);
    for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
    const left = (await this.ctx.storage.list({ prefix: "fb:" })).size;
    await this.ctx.storage.put("fbcount", left);
    return keys.length;
  }
}

async function senderHash(req, env) {
  const ip = req.headers.get("CF-Connecting-IP") || "local", day = Math.floor(Date.now() / 86400e3);
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${env.RELAY_KEY}|${day}|${ip}`));
  return [...new Uint8Array(d).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function authorized(req, env) {
  const got = req.headers.get("Authorization") || "", want = "Bearer " + (env.RELAY_KEY || "");
  if (!env.RELAY_KEY || got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

const json = (body, status = 200, extra = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS, ...extra } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url), store = env.STORE.get(env.STORE.idFromName("one"));
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (req.method === "PUT") {
      if (!authorized(req, env)) return json({ error: "no" }, 401);
      const body = await req.arrayBuffer();
      if (url.pathname === "/v1/live") {
        if (body.byteLength > MAX_LIVE) return json({ error: "too big" }, 413);
        const text = new TextDecoder().decode(body);
        try { if (JSON.parse(text).v !== 1) throw 0; } catch { return json({ error: "bad" }, 400); }
        await store.putLive(text);
        return json({ ok: true });
      }
      if (url.pathname === "/v1/elements") {
        if (body.byteLength > MAX_ELEMENTS) return json({ error: "too big" }, 413);
        await store.putElements(new Uint8Array(body));
        return json({ ok: true });
      }
      return json({ error: "not found" }, 404);
    }

    if (url.pathname === "/v1/feedback") {
      if (req.method === "POST") {
        if (+(req.headers.get("content-length") || 0) > FB.maxBody) return json({ error: "too big" }, 413);
        const body = await req.arrayBuffer();
        if (body.byteLength > FB.maxBody) return json({ error: "too big" }, 413);
        const { item, error } = parseFeedback(new TextDecoder().decode(body));
        if (error) return json({ error }, 400);
        const r = await store.addFeedback(item, await senderHash(req, env));
        if (r === "slow down") return json({ error: "Too many messages from here. Try again in an hour." }, 429);
        if (r === "busy") return json({ error: "The inbox is full right now. Try again tomorrow." }, 503);
        return json({ ok: true });
      }
      if (!authorized(req, env)) return json({ error: "no" }, 401);
      if (req.method === "GET") return json({ items: await store.listFeedback() }, 200, { "cache-control": "no-store" });
      if (req.method === "DELETE") {
        const upto = url.searchParams.get("upto") || "";
        if (!/^\d{14}-[0-9a-f]{8}$/.test(upto)) return json({ error: "bad upto" }, 400);
        return json({ cleared: await store.clearFeedback(upto) });
      }
      return json({ error: "not found" }, 404);
    }

    if (req.method === "GET" && url.pathname === "/v1/live") {
      const live = await store.getLive();
      if (!live) return json({ v: 1, none: true }, 200, { "cache-control": "no-store" });
      const age = (Date.now() - live.at) / 1000;
      return json(live.text.replace(/}\s*$/, `,"age_s":${age.toFixed(1)}}`), 200, { "cache-control": "no-store" });
    }
    if (req.method === "GET" && url.pathname === "/v1/elements") {
      const el = await store.getElements();
      if (!el) return json({ error: "not yet" }, 404);
      return new Response(el.bytes, { encodeBody: "manual",
        headers: { "content-type": "application/json", "content-encoding": "gzip", "cache-control": "public, max-age=3600", ...CORS } });
    }
    if (req.method === "GET" && url.pathname === "/") return json({ name: "Sky Dome live-demo relay" });
    return json({ error: "not found" }, 404);
  },
};
