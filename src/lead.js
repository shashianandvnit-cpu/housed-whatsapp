import { ENTRY, FORM_URL } from "./lib.js";
import { alertLostLead } from "./alert.js";

const ALLOWED_ORIGIN = "https://www.housed.co.in";
const RATE_LIMIT = 10;
const RATE_WINDOW = 60 * 60;
const AUDIT_TTL = 90 * 24 * 60 * 60;
const GOOGLE_TIMEOUT_MS = 8000;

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
// Returns {limited, first}: `first` is true only for the first rejection in a window, so the audit trail
// records it once and a flood of rejected requests cannot burn the KV write quota.
async function overLimit(env, ip) {
  const key = `rl:${ip}:${Math.floor(Date.now() / 1000 / RATE_WINDOW)}`;
  const count = Number(await env.LEADS.get(key)) || 0;
  if (count < RATE_LIMIT) {
    await env.LEADS.put(key, String(count + 1), { expirationTtl: RATE_WINDOW + 60 });
    return { limited: false, first: false };
  }
  if (count === RATE_LIMIT) {
    await env.LEADS.put(key, String(count + 1), { expirationTtl: RATE_WINDOW + 60 });
    return { limited: true, first: true };
  }
  return { limited: true, first: false };
}

// One KV record per /lead request that reaches the handler, so a lead can be reconciled against Sys 1 later.
// Holds no name, no full phone number and no IP: last four digits, the form values and the outcome only.
async function writeAudit(env, rec) {
  const stamp = rec.ts.replace(/[-:.]/g, "");
  const key = `audit:${stamp}:${Math.random().toString(36).slice(2, 6)}`;
  try {
    await env.LEADS.put(key, JSON.stringify(rec), { expirationTtl: AUDIT_TTL });
  } catch (err) {
    console.error(`audit write failed, continuing: ${err.message}`);
  }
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

  const rec = { ts: new Date().toISOString(), outcome: "error", country: request.cf?.country ?? null, ray: request.headers.get("cf-ray") };
  let res;
  try {
    res = await processLead(request, env, fetchImpl, rec);
  } catch (err) {
    rec.error = err.message;
    console.error(`lead handler error: ${err.message}`);
    res = new Response(null, { status: 500, headers: cors });
  }
  rec.status = res.status;
  if (!rec.skipAudit) await writeAudit(env, rec);
  delete rec.skipAudit;
  return res;
}

async function processLead(request, env, fetchImpl, rec) {
  // The limiter is best-effort: if KV is down or over quota, accept the lead rather than lose it.
  try {
    const lim = await overLimit(env, request.headers.get("cf-connecting-ip") ?? "unknown");
    if (lim.limited) {
      rec.outcome = "rate_limited";
      rec.skipAudit = !lim.first;
      return json(429, { ok: false, error: "rate_limited" }, cors);
    }
  } catch (err) {
    console.error(`rate limiter unavailable, failing open: ${err.message}`);
  }

  let f;
  try {
    f = await readFields(request);
  } catch {
    rec.outcome = "bad_request";
    return json(400, { ok: false, error: "bad_request" }, cors);
  }

  const phone = normalizePhone(f.phone);
  const name = str(f.name, 100);
  Object.assign(rec, {
    phone_last4: phone ? phone.slice(-4) : null,
    name_present: Boolean(name),
    property: str(f.property), owner: str(f.owner), lead_type: str(f.lead_type) || "Normal", move_in: str(f.move_in),
    lead_source: str(f.lead_source) || "website", gclid: str(f.gclid, 500), gbraid: str(f.gbraid, 500), wbraid: str(f.wbraid, 500), ctwa_clid: str(f.ctwa_clid, 500),
  });
  if (!phone) {
    rec.outcome = "bad_phone";
    return json(400, { ok: false, error: "phone" }, cors);
  }
  if (!name) {
    rec.outcome = "bad_name";
    return json(400, { ok: false, error: "name" }, cors);
  }

  const body = new URLSearchParams({
    [ENTRY.name]: name,
    [ENTRY.mobile]: phone,
    [ENTRY.property]: rec.property,
    [ENTRY.source]: "Other",
    [ENTRY.owner]: rec.owner,
    [ENTRY.leadType]: rec.lead_type,
    [ENTRY.moveIn]: rec.move_in,
    [ENTRY.leadSource]: rec.lead_source,
    [ENTRY.gclid]: rec.gclid,
    [ENTRY.ctwaClid]: rec.ctwa_clid,
  });
  // gbraid and wbraid go to the form only once Sys 1 has added the fields: set ENTRY_GBRAID / ENTRY_WBRAID
  // (e.g. "entry.123456789") as Worker vars. Until then they live in the audit record alone. Empty values are not sent.
  rec.braid_forwarded = [];
  for (const [field, varName] of [["gbraid", "ENTRY_GBRAID"], ["wbraid", "ENTRY_WBRAID"]]) {
    if (rec[field] && /^entry\.\d+$/.test(env[varName] ?? "")) {
      body.set(env[varName], rec[field]);
      rec.braid_forwarded.push(field);
    }
  }

  // Google gets a bounded wait so a hung request becomes a visible failure (and an operator alert) rather than a
  // browser-side abort after the lead may already be lost.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(env.GOOGLE_TIMEOUT_MS) || GOOGLE_TIMEOUT_MS);
  let reason = "";
  try {
    const res = await fetchImpl(FORM_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      redirect: "manual",
      signal: ctl.signal,
    });
    rec.google_status = res.status;
    if (res.status === 200 || res.status === 302) {
      rec.outcome = "ok";
      return json(200, { ok: true }, cors);
    }
    rec.outcome = "google_rejected";
    reason = `Google Form answered HTTP ${res.status}`;
    console.error(`lead form POST status ${res.status}`);
  } catch (err) {
    rec.outcome = "google_error";
    rec.error = err.name === "AbortError" ? "timeout" : err.message;
    reason = err.name === "AbortError" ? "Google Form timed out" : "Google Form request failed";
    console.error(`lead form POST error: ${rec.error}`);
  } finally {
    clearTimeout(timer);
  }
  await alertLostLead(env, { name, phone, property: rec.property, owner: rec.owner, move_in: rec.move_in, gclid: rec.gclid, gbraid: rec.gbraid, wbraid: rec.wbraid, ctwa_clid: rec.ctwa_clid }, reason, fetchImpl);
  return new Response(null, { status: 502, headers: cors });
}
