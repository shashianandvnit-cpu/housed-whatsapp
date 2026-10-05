// Click counter for the Friday brief: how many visitors tapped WhatsApp or Call, per page, per day.
//
// What is stored: one KV counter per IST date, page and kind (`c:2026-10-05:pg-in-kharadi:wa`). Nothing else: no IP, no
// user agent, no cf-ray, no per-visitor record, no audit entry. The one piece of per-visitor state is the rate-limit marker,
// which holds a salted hash of the address for one hour (the salt is a Worker secret, the day is mixed in), never the
// address itself. If the salt is missing there is no limiter rather than an unsalted hash, which could be reversed.
import { safeEqual } from "./lib.js";

const ALLOWED_ORIGIN = "https://www.housed.co.in";
export const PAGES = ["home", "pg-in-kharadi", "girls-pg-in-viman-nagar", "faq", "privacy", "terms", "rules"];
export const KINDS = ["wa", "call"];
const RATE_LIMIT = 10;
const RATE_WINDOW = 60 * 60;
const COUNTER_TTL = 120 * 24 * 60 * 60;
const MAX_DAYS = 31;
const MAX_BODY = 1024;

const cors = { "access-control-allow-origin": ALLOWED_ORIGIN, vary: "Origin" };
const IST_OFFSET_MS = 330 * 60 * 1000;

export const istDate = (ms = Date.now()) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

function normalizePage(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "/") return "home";
  const slug = s.replace(/^\/+/, "");
  return PAGES.includes(slug) ? slug : null;
}

function normalizeKind(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return KINDS.includes(s) ? s : null;
}

// k and p come from the query string first; if either is missing, from a small form-encoded, text/plain or JSON body
// (navigator.sendBeacon with a string sends text/plain, which needs no CORS preflight).
async function readParams(request, url) {
  let k = url.searchParams.get("k");
  let p = url.searchParams.get("p");
  if (k !== null && p !== null) return { k, p };
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return { k, p };
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      const j = await request.json();
      k ??= j?.k;
      p ??= j?.p;
    } else if (type.includes("application/x-www-form-urlencoded") || type.includes("text/plain")) {
      const q = new URLSearchParams((await request.text()).slice(0, MAX_BODY));
      k ??= q.get("k");
      p ??= q.get("p");
    }
  } catch {
    // an unreadable body just leaves the fields missing
  }
  return { k, p };
}

async function limiterKey(env, ip) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.COUNT_SALT), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ip}|${istDate()}`));
  const hex = [...new Uint8Array(mac)].slice(0, 10).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `rlc:${hex}:${Math.floor(Date.now() / 1000 / RATE_WINDOW)}`;
}

// Best-effort, like /lead's: KV is not atomic, and if KV or the salt is unavailable the click is counted anyway.
async function overLimit(env, request) {
  if (!env.COUNT_SALT) {
    console.error("click limiter off: COUNT_SALT is not set");
    return false;
  }
  try {
    const key = await limiterKey(env, request.headers.get("cf-connecting-ip") ?? "unknown");
    const count = Number(await env.LEADS.get(key)) || 0;
    if (count >= RATE_LIMIT) return true;
    await env.LEADS.put(key, String(count + 1), { expirationTtl: RATE_WINDOW + 60 });
  } catch {
    console.error("click limiter unavailable, failing open");
  }
  return false;
}

export async function handleClick(request, env) {
  if (request.headers.get("origin") !== ALLOWED_ORIGIN) return new Response("forbidden", { status: 403 });
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" } });
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: cors });

  const { k, p } = await readParams(request, new URL(request.url));
  const kind = normalizeKind(k);
  const page = normalizePage(p);
  if (!kind || !page) return new Response(null, { status: 400, headers: cors });

  if (await overLimit(env, request)) return new Response(null, { status: 429, headers: cors });

  const key = `c:${istDate()}:${page}:${kind}`;
  try {
    const n = (Number(await env.LEADS.get(key)) || 0) + 1;
    await env.LEADS.put(key, String(n), { metadata: { n }, expirationTtl: COUNTER_TTL });
  } catch {
    console.error("click counter not written: KV unavailable");
  }
  return new Response(null, { status: 204, headers: cors });
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export async function handleSummary(request, env) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
  if (!env.SUMMARY_TOKEN) return new Response(null, { status: 503 });
  const m = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "");
  if (!m || !safeEqual(m[1], env.SUMMARY_TOKEN)) return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="click-summary"' } });

  const raw = new URL(request.url).searchParams.get("days");
  const days = raw === null ? 7 : /^\d+$/.test(raw) ? Number(raw) : 0;
  if (days < 1 || days > MAX_DAYS) return json(400, { error: `days must be a whole number from 1 to ${MAX_DAYS}` });

  const to = istDate();
  const from = istDate(Date.now() - (days - 1) * 86400000);
  const counts = {};
  const totals = { wa: 0, call: 0, by_page: {} };
  let skipped = 0;
  try {
    let cursor;
    do {
      const page = await env.LEADS.list({ prefix: "c:", cursor });
      for (const { name, metadata } of page.keys) {
        const parts = /^c:(\d{4}-\d{2}-\d{2}):([a-z-]+):([a-z]+)$/.exec(name);
        if (!parts) { skipped++; continue; }
        const [, date, pg, kind] = parts;
        if (date < from || date > to) continue;
        const n = metadata?.n;
        if (!PAGES.includes(pg) || !KINDS.includes(kind) || !Number.isInteger(n) || n < 0) { skipped++; continue; }
        counts[date] ??= {};
        counts[date][pg] ??= { wa: 0, call: 0 };
        counts[date][pg][kind] += n;
        totals[kind] += n;
        totals.by_page[pg] ??= { wa: 0, call: 0 };
        totals.by_page[pg][kind] += n;
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  } catch {
    console.error("click summary unavailable: KV list failed");
    return new Response(null, { status: 503 });
  }
  return json(200, { generated_at: new Date().toISOString(), timezone: "Asia/Kolkata", days, from, to, counts, totals, skipped,
    note: "Counts are taps on the WhatsApp or Call buttons, one per tap, not people. A visitor over 10 taps an hour is not counted." });
}
