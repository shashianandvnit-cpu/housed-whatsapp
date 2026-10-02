import { describe, expect, it, vi } from "vitest";
import { handle } from "../src/index.js";
import { buildFormBody, extractLeads, FORM_URL, nationalNumber, propertyFromText } from "../src/lib.js";
import { buildLeadSubmittedEvent, sendCapi } from "../src/capi.js";

const APP_SECRET = "test-app-secret";
const VERIFY_TOKEN = "test-verify-token";

class FakeKV {
  store = new Map();
  async get(k) {
    return this.store.get(k) ?? null;
  }
  async put(k, v) {
    this.store.set(k, v);
  }
}

const envWith = (extra = {}) => ({ APP_SECRET, VERIFY_TOKEN, LEADS: new FakeKV(), DRY_RUN: "false", ...extra });

async function sign(body, secret = APP_SECRET) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return "sha256=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function post(env, payload, { fetchImpl, signature } = {}) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const req = new Request("https://x.workers.dev/", {
    method: "POST",
    headers: { "x-hub-signature-256": signature ?? (await sign(body)) },
    body,
  });
  return handle(req, env, fetchImpl ?? vi.fn(async () => new Response("", { status: 200 })));
}

const wrap = (value) => ({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field: "messages", value }] }] });

const plainMessage = wrap({
  contacts: [{ profile: { name: "Asha Rao" }, wa_id: "919876543210" }],
  messages: [{ from: "919876543210", id: "wamid.1", timestamp: "1790000000", type: "text", text: { body: "Hi Housed Infinity" } }],
});

const ctwaMessage = wrap({
  contacts: [{ profile: { name: "Ravi K" }, wa_id: "919811122233" }],
  messages: [
    {
      from: "919811122233",
      id: "wamid.2",
      timestamp: "1790000100",
      type: "text",
      text: { body: "Hi Housed Goodluck" },
      referral: {
        source_url: "https://fb.me/abc",
        source_id: "120000000000",
        source_type: "ad",
        headline: "Co-living in Viman Nagar",
        ctwa_clid: "ARAkLkA8rmlFeiCktEJQ-QTwRiyYHAFDLMNDBH0CD3qpjd0HR4irJ6LEkR7JwFF4XvmcELbVHoh1Cj9bgHPq2kPb",
      },
    },
  ],
});

const statusOnly = wrap({ statuses: [{ id: "wamid.9", status: "delivered", recipient_id: "919876543210" }] });

describe("GET verification", () => {
  const get = (qs, env = envWith()) => handle(new Request(`https://x.workers.dev/?${qs}`), env);
  it("echoes the challenge on a correct token", async () => {
    const res = await get(`hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=12345`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("12345");
  });
  it("403 on wrong token", async () => {
    expect((await get("hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1")).status).toBe(403);
  });
  it("403 on wrong mode", async () => {
    expect((await get(`hub.mode=other&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1`)).status).toBe(403);
  });
  it("500 when the secret is not configured", async () => {
    expect((await get("hub.mode=subscribe&hub.verify_token=x&hub.challenge=1", envWith({ VERIFY_TOKEN: undefined }))).status).toBe(500);
  });
});

describe("POST signature", () => {
  it("401 on a bad signature", async () => {
    expect((await post(envWith(), plainMessage, { signature: await sign("{}") })).status).toBe(401);
  });
  it("401 on a missing or malformed header", async () => {
    expect((await post(envWith(), plainMessage, { signature: "garbage" })).status).toBe(401);
  });
  it("500 when APP_SECRET is not configured", async () => {
    expect((await post(envWith({ APP_SECRET: undefined }), plainMessage)).status).toBe(500);
  });
  it("does not parse before verifying", async () => {
    const env = envWith();
    const fetchImpl = vi.fn();
    await post(env, plainMessage, { signature: "sha256=" + "0".repeat(64), fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(env.LEADS.store.size).toBe(0);
  });
});

describe("parsing and mapping", () => {
  it("extracts name, phone and Infinity for a plain message", () => {
    const [lead] = extractLeads(plainMessage);
    expect(lead).toMatchObject({ phone: "919876543210", name: "Asha Rao", property: "Infinity", ctwaClid: "" });
  });
  it("extracts ctwa_clid from the referral and maps Goodluck", () => {
    const [lead] = extractLeads(ctwaMessage);
    expect(lead.ctwaClid).toMatch(/^ARAkLkA8/);
    expect(lead.property).toBe("Goodluck");
  });
  it("ignores status events", () => {
    expect(extractLeads(statusOnly)).toEqual([]);
  });
  it("falls back to 'WhatsApp lead' when no profile name", () => {
    const p = wrap({ messages: [{ from: "919000000001", type: "text", text: { body: "hi" }, timestamp: "1" }] });
    expect(extractLeads(p)[0].name).toBe("WhatsApp lead");
  });
  it("non-text first message maps to Infinity", () => {
    const p = wrap({ messages: [{ from: "919000000002", type: "image", image: { id: "i" }, timestamp: "1" }] });
    expect(extractLeads(p)[0].property).toBe("Infinity");
  });
  it("keeps only the first message per sender in a batch", () => {
    const p = wrap({
      messages: [
        { from: "919000000003", type: "text", text: { body: "Goodluck" }, timestamp: "1" },
        { from: "919000000003", type: "text", text: { body: "hello again" }, timestamp: "2" },
      ],
    });
    const leads = extractLeads(p);
    expect(leads).toHaveLength(1);
    expect(leads[0].property).toBe("Goodluck");
  });
  it("keyword match is case-insensitive and covers Viman Nagar", () => {
    expect(propertyFromText("GOODLUCK please")).toBe("Goodluck");
    expect(propertyFromText("rooms in viman NAGAR?")).toBe("Goodluck");
    expect(propertyFromText("Hi Housed")).toBe("Infinity");
    expect(propertyFromText(undefined)).toBe("Infinity");
  });
  it("strips 91 only from 12-digit numbers", () => {
    expect(nationalNumber("919876543210")).toBe("9876543210");
    expect(nationalNumber("14155550123")).toBe("14155550123");
  });
});

describe("form body", () => {
  it("fills every entry per the spec (Goodluck + clid)", () => {
    const [lead] = extractLeads(ctwaMessage);
    const b = buildFormBody(lead);
    expect(b.get("entry.1606928510")).toBe("Ravi K");
    expect(b.get("entry.1152094147")).toBe("9811122233");
    expect(b.get("entry.642090360")).toBe("Goodluck");
    expect(b.get("entry.173879803")).toBe("Other");
    expect(b.get("entry.2042857620")).toBe("Naresh");
    expect(b.get("entry.1035839828")).toBe("Normal");
    expect(b.get("entry.2046634026")).toBe("whatsapp_ctwa");
    expect(b.get("entry.1144445797")).toBe(lead.ctwaClid);
  });
  it("Infinity owner is CT Kharadi", () => {
    expect(buildFormBody(extractLeads(plainMessage)[0]).get("entry.2042857620")).toBe("CT Kharadi");
  });
});

describe("handler: live mode (DRY_RUN=false, form mocked)", () => {
  it("posts the form once and writes the dedupe key", async () => {
    const env = envWith();
    const fetchImpl = vi.fn(async () => new Response("", { status: 200 }));
    const res = await post(env, ctwaMessage, { fetchImpl });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe(FORM_URL);
    expect(env.LEADS.store.has("lead:919811122233")).toBe(true);
  });
  it("a repeat within 24h is logged, not submitted", async () => {
    const env = envWith();
    const fetchImpl = vi.fn(async () => new Response("", { status: 200 }));
    await post(env, ctwaMessage, { fetchImpl });
    const res = await post(env, ctwaMessage, { fetchImpl });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const log = JSON.parse(env.LEADS.store.get("dup:919811122233"));
    expect(log).toHaveLength(1);
    expect(log[0].ts).toBeTruthy();
  });
  it("form failure -> 500 and no dedupe key, so Meta's retry succeeds", async () => {
    const env = envWith();
    const res = await post(env, plainMessage, { fetchImpl: vi.fn(async () => new Response("", { status: 500 })) });
    expect(res.status).toBe(500);
    expect(env.LEADS.store.has("lead:919876543210")).toBe(false);
    const retry = await post(env, plainMessage, { fetchImpl: vi.fn(async () => new Response("", { status: 200 })) });
    expect(retry.status).toBe(200);
    expect(env.LEADS.store.has("lead:919876543210")).toBe(true);
  });
  it("status-only payload: 200, no form call", async () => {
    const fetchImpl = vi.fn();
    expect((await post(envWith(), statusOnly, { fetchImpl })).status).toBe(200);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("valid signature on non-JSON body: 200", async () => {
    expect((await post(envWith(), "not json")).status).toBe(200);
  });
});

describe("handler: DRY_RUN", () => {
  it("defaults to dry when the flag is unset: no form call, only dry: keys", async () => {
    const env = envWith({ DRY_RUN: undefined });
    const fetchImpl = vi.fn();
    const res = await post(env, ctwaMessage, { fetchImpl });
    expect(res.status).toBe(200);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect([...env.LEADS.store.keys()]).toEqual(["dry:lead:919811122233"]);
  });
  it("dry duplicates go to dry:dup, never the live keys", async () => {
    const env = envWith({ DRY_RUN: "true" });
    await post(env, plainMessage);
    await post(env, plainMessage);
    expect([...env.LEADS.store.keys()].sort()).toEqual(["dry:dup:919876543210", "dry:lead:919876543210"]);
  });
});

describe("CAPI stub", () => {
  const lead = { phone: "919811122233", ctwaClid: "CLID", timestamp: 1790000100 };
  it("builds a LeadSubmitted event with a hashed phone", async () => {
    const { data } = await buildLeadSubmittedEvent(lead);
    expect(data[0]).toMatchObject({ event_name: "LeadSubmitted", action_source: "business_messaging", messaging_channel: "whatsapp" });
    expect(data[0].user_data.ctwa_clid).toBe("CLID");
    expect(data[0].user_data.ph[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(data)).not.toContain(lead.phone);
  });
  it("is disabled by default and never touches the network", async () => {
    const f = vi.fn();
    expect(await sendCapi({}, lead, f)).toEqual({ sent: false, reason: "disabled" });
    expect(await sendCapi({ CAPI_ENABLED: "true" }, lead, f)).toEqual({ sent: false, reason: "missing-credentials" });
    expect(f).not.toHaveBeenCalled();
  });
  it("sends only when enabled with credentials and a clid", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    const env = { CAPI_ENABLED: "true", CAPI_DATASET_ID: "123", CAPI_TOKEN: "t" };
    expect((await sendCapi(env, lead, f)).sent).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    expect(await sendCapi(env, { ...lead, ctwaClid: "" }, f)).toEqual({ sent: false, reason: "no-ctwa-clid" });
  });
});
