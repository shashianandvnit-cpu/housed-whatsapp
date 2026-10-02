export const FORM_URL =
  "https://docs.google.com/forms/d/e/1FAIpQLSeXKpGzK1s3wfLukQ2RsZ1K3Av8zmyS5erwzDrrg2r_d1x8wA/formResponse";

export const ENTRY = {
  name: "entry.1606928510",
  mobile: "entry.1152094147",
  property: "entry.642090360",
  source: "entry.173879803",
  owner: "entry.2042857620",
  leadType: "entry.1035839828",
  leadSource: "entry.2046634026",
  ctwaClid: "entry.1144445797",
  gclid: "entry.645389533",
  moveIn: "entry.800289173",
};

const OWNER_BY_PROPERTY = { Infinity: "Naresh", Goodluck: "Naresh" };

export function safeEqual(a, b) {
  const x = String(a);
  const y = String(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

function hexToBytes(hex) {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// header: "sha256=<hex>"; rawBody: the exact request bytes as a string/ArrayBuffer.
// crypto.subtle.verify compares in constant time.
export async function verifySignature(rawBody, header, appSecret) {
  if (!header || !header.startsWith("sha256=")) return false;
  const sig = hexToBytes(header.slice(7));
  if (!sig) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const data = typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
  return crypto.subtle.verify("HMAC", key, sig, data);
}

export function propertyFromText(text) {
  return /goodluck|viman nagar/i.test(text || "") ? "Goodluck" : "Infinity";
}

// 91XXXXXXXXXX (12 digits) -> last 10; anything else -> digits as-is.
export function nationalNumber(digits) {
  return digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
}

// Returns one lead per sender (first message in the payload); statuses are ignored.
export function extractLeads(payload) {
  const leads = new Map();
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value ?? {};
      const names = new Map();
      for (const c of value.contacts ?? []) {
        if (c?.wa_id) names.set(c.wa_id, c?.profile?.name);
      }
      for (const m of value.messages ?? []) {
        const phone = String(m?.from ?? "").replace(/\D/g, "");
        if (!phone || leads.has(phone)) continue;
        const text = m.type === "text" ? m.text?.body ?? "" : "";
        leads.set(phone, {
          phone,
          name: names.get(m.from) || "WhatsApp lead",
          property: propertyFromText(text),
          ctwaClid: m.referral?.ctwa_clid ?? "",
          timestamp: Number(m.timestamp) || 0,
        });
      }
    }
  }
  return [...leads.values()];
}

export function buildFormBody(lead) {
  return new URLSearchParams({
    [ENTRY.name]: lead.name,
    [ENTRY.mobile]: nationalNumber(lead.phone),
    [ENTRY.property]: lead.property,
    [ENTRY.source]: "Other",
    [ENTRY.owner]: OWNER_BY_PROPERTY[lead.property],
    [ENTRY.leadType]: "Normal",
    [ENTRY.leadSource]: "whatsapp_ctwa",
    [ENTRY.ctwaClid]: lead.ctwaClid,
  });
}
