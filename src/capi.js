async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Stub: payload shape for the Meta Conversions API LeadSubmitted event.
// Field set must be checked against Meta's business-messaging CAPI docs before enabling.
export async function buildLeadSubmittedEvent({ phone, ctwaClid, timestamp }) {
  return {
    data: [
      {
        event_name: "LeadSubmitted",
        event_time: timestamp || Math.floor(Date.now() / 1000),
        action_source: "business_messaging",
        messaging_channel: "whatsapp",
        user_data: { ctwa_clid: ctwaClid, ph: [await sha256Hex(phone)] },
      },
    ],
  };
}

// Disabled until CAPI_ENABLED === "true" and both CAPI_DATASET_ID and CAPI_TOKEN exist.
export async function sendCapi(env, lead, fetchImpl = fetch) {
  if (env.CAPI_ENABLED !== "true") return { sent: false, reason: "disabled" };
  if (!env.CAPI_DATASET_ID || !env.CAPI_TOKEN) return { sent: false, reason: "missing-credentials" };
  if (!lead.ctwaClid) return { sent: false, reason: "no-ctwa-clid" };
  const body = await buildLeadSubmittedEvent(lead);
  const res = await fetchImpl(`https://graph.facebook.com/v21.0/${env.CAPI_DATASET_ID}/events`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.CAPI_TOKEN}` },
    body: JSON.stringify(body),
  });
  return { sent: res.ok, status: res.status };
}
