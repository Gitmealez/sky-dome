// Sky Dome live-demo relay. The Mac (backend/relay.py) PUTs a tiny public feed with a write key;
// the app's demo GETs it. Nothing here can reach the Mac or the dish: it only stores what it was sent.
//   PUT /v1/live       small JSON (area rounded to ~10 km, online, signal, satellite on, last switches)
//   PUT /v1/elements   gzip JSON, the public constellation elements (every few hours)
//   GET /v1/live, GET /v1/elements
import { DurableObject } from "cloudflare:workers";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Max-Age": "86400" };
const MAX_LIVE = 4096, MAX_ELEMENTS = 1.8 * 1024 * 1024;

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
