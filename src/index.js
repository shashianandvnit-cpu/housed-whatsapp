import { FORM_URL, buildFormBody, extractLeads, safeEqual, verifySignature } from "./lib.js";
import { sendCapi } from "./capi.js";
import { handleLeadRoute } from "./lead.js";
import { handleClick, handleSummary } from "./count.js";

const DEDUPE_TTL = 24 * 60 * 60;
const DUP_LOG_TTL = 30 * 24 * 60 * 60;
const DUP_LOG_MAX = 50;

const mask = (phone) => `***${phone.slice(-4)}`;

async function postForm(lead, fetchImpl) {
  const res = await fetchImpl(FORM_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: buildFormBody(lead).toString(),
    redirect: "manual",
  });
  // Google Forms answers 200 (or a 302 to the confirmation page) on success.
  if (res.status >= 400) throw new Error(`form POST failed: ${res.status}`);
}

async function handleLead(lead, env, fetchImpl) {
  const dry = env.DRY_RUN !== "false";
  const prefix = dry ? "dry:" : "";
  const leadKey = `${prefix}lead:${lead.phone}`;

  if (await env.LEADS.get(leadKey)) {
    const dupKey = `${prefix}dup:${lead.phone}`;
    const log = JSON.parse((await env.LEADS.get(dupKey)) || "[]");
    log.push({ ts: new Date().toISOString(), ctwa_clid: lead.ctwaClid });
    await env.LEADS.put(dupKey, JSON.stringify(log.slice(-DUP_LOG_MAX)), { expirationTtl: DUP_LOG_TTL });
    console.log(`duplicate ${mask(lead.phone)} logged`);
    return;
  }

  if (dry) {
    console.log(`DRY_RUN would post ${mask(lead.phone)} property=${lead.property} clid=${lead.ctwaClid ? "yes" : "no"}`);
  } else {
    await postForm(lead, fetchImpl);
  }
  await env.LEADS.put(leadKey, JSON.stringify({ ts: new Date().toISOString(), ctwa_clid: lead.ctwaClid }), {
    expirationTtl: DEDUPE_TTL,
  });
  if (!dry) await sendCapi(env, lead, fetchImpl);
}

export async function handle(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);

  if (url.pathname === "/lead") return handleLeadRoute(request, env, fetchImpl);
  if (url.pathname === "/c") return handleClick(request, env);
  if (url.pathname === "/c/summary") return handleSummary(request, env);

  if (request.method === "GET") {
    if (!env.VERIFY_TOKEN) return new Response("not configured", { status: 500 });
    const p = url.searchParams;
    if (p.get("hub.mode") === "subscribe" && safeEqual(p.get("hub.verify_token") ?? "", env.VERIFY_TOKEN)) {
      return new Response(p.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("forbidden", { status: 403 });
  }

  if (request.method === "POST") {
    if (!env.APP_SECRET) return new Response("not configured", { status: 500 });
    const raw = await request.arrayBuffer();
    if (!(await verifySignature(raw, request.headers.get("x-hub-signature-256"), env.APP_SECRET))) {
      return new Response("bad signature", { status: 401 });
    }
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return new Response("ok", { status: 200 });
    }
    let failed = false;
    for (const lead of extractLeads(payload)) {
      try {
        await handleLead(lead, env, fetchImpl);
      } catch (err) {
        failed = true;
        console.error(`lead ${mask(lead.phone)} failed: ${err.message}`);
      }
    }
    // 500 makes Meta retry; successful leads are already deduped, so a retry is safe.
    return new Response(failed ? "retry" : "ok", { status: failed ? 500 : 200 });
  }

  return new Response("method not allowed", { status: 405 });
}

export default { fetch: (request, env) => handle(request, env) };
