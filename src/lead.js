import { ENTRY, FORM_URL } from "./lib.js";

const ALLOWED_ORIGIN = "https://www.housed.co.in";
const RATE_LIMIT = 10;
const RATE_WINDOW = 60 * 60;

const cors = { "access-control-allow-origin": ALLOWED_ORIGIN, vary: "Origin" };
const json = (status, body, extra = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });

// Accepts 10 digits, optionally prefixed +91 / 91 / 0 (what the site's form accepts).
export function normalizePhone(raw) {
  let d = String(raw ?? "").replace(/[\s\-]/g, "").replace(/^\+/, "");
  if (!/^\d+$/.test(d)) return null;
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^\d{10}$/.test(d) ? d : null;
}

const str = (v, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function readFields(request) {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  }
  return Object.fromEntries(await request.formData());
}

// Best-effort limiter: KV is not atomic, so a burst can overshoot slightly.
async function overLimit(env, ip) {
  const key = `rl:${ip}:${Math.floor(Date.now() / 1000 / RATE_WINDOW)}`;
  const count = Number(await env.LEADS.get(key)) || 0;
  if (count >= RATE_LIMIT) return true;
  await env.LEADS.put(key, String(count + 1), { expirationTtl: RATE_WINDOW + 60 });
  return false;
}

export async function handleLeadRoute(request, env, fetchImpl) {
  if (request.headers.get("origin") !== ALLOWED_ORIGIN) return new Response("forbidden", { status: 403 });

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...cors, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" },
    });
  }
  if (request.method !== "POST") return json(405, { ok: false }, cors);

  // The limiter is best-effort: if KV is down or over quota, accept the lead rather than lose it.
  try {
    if (await overLimit(env, request.headers.get("cf-connecting-ip") ?? "unknown")) {
      return json(429, { ok: false, error: "rate_limited" }, cors);
    }
  } catch (err) {
    console.error(`rate limiter unavailable, failing open: ${err.message}`);
  }

  let f;
  try {
    f = await readFields(request);
  } catch {
    return json(400, { ok: false, error: "bad_request" }, cors);
  }

  const phone = normalizePhone(f.phone);
  if (!phone) return json(400, { ok: false, error: "phone" }, cors);
  const name = str(f.name, 100);
  if (!name) return json(400, { ok: false, error: "name" }, cors);

  const body = new URLSearchParams({
    [ENTRY.name]: name,
    [ENTRY.mobile]: phone,
    [ENTRY.property]: str(f.property),
    [ENTRY.source]: "Other",
    [ENTRY.owner]: str(f.owner),
    [ENTRY.leadType]: str(f.lead_type) || "Normal",
    [ENTRY.moveIn]: str(f.move_in),
    [ENTRY.leadSource]: str(f.lead_source) || "website",
    [ENTRY.gclid]: str(f.gclid, 500),
    [ENTRY.ctwaClid]: str(f.ctwa_clid, 500),
  });

  try {
    const res = await fetchImpl(FORM_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      redirect: "manual",
    });
    if (res.status === 200 || res.status === 302) return json(200, { ok: true }, cors);
    console.error(`lead form POST status ${res.status}`);
  } catch (err) {
    console.error(`lead form POST error: ${err.message}`);
  }
  return new Response(null, { status: 502, headers: cors });
}
