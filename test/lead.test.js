import { describe, expect, it, vi } from "vitest";
import { handle } from "../src/index.js";
import { normalizePhone } from "../src/lead.js";
import { FORM_URL } from "../src/lib.js";

const ORIGIN = "https://www.housed.co.in";

class FakeKV {
  store = new Map();
  opts = new Map();
  async get(k) {
    return this.store.get(k) ?? null;
  }
  async put(k, v, o) {
    this.store.set(k, v);
    this.opts.set(k, o);
  }
}
const audits = (e) => [...e.LEADS.store].filter(([k]) => k.startsWith("audit:")).map(([, v]) => JSON.parse(v));

const env = () => ({ LEADS: new FakeKV(), DRY_RUN: "true" }); // DRY_RUN must not matter here
const fields = {
  name: "Asha Rao",
  phone: "9876543210",
  property: "Infinity",
  owner: "Naresh",
  lead_type: "Normal",
  move_in: "Within 7 days",
  lead_source: "website",
  gclid: "G123",
  ctwa_clid: "",
};
const req = (body, { origin = ORIGIN, ip = "1.2.3.4", method = "POST" } = {}) =>
  new Request("https://x.workers.dev/lead", {
    method,
    headers: { "content-type": "application/json", ...(origin ? { origin } : {}), "cf-connecting-ip": ip },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
const ok = () => vi.fn(async () => new Response("", { status: 200 }));

describe("POST /lead", () => {
  it("forwards to the form with the right entry IDs and returns 200 (DRY_RUN=true ignored)", async () => {
    const f = ok();
    const res = await handle(req(fields), env(), f);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe(FORM_URL);
    const b = new URLSearchParams(f.mock.calls[0][1].body);
    expect(b.get("entry.1606928510")).toBe("Asha Rao");
    expect(b.get("entry.1152094147")).toBe("9876543210");
    expect(b.get("entry.642090360")).toBe("Infinity");
    expect(b.get("entry.173879803")).toBe("Other");
    expect(b.get("entry.2042857620")).toBe("Naresh");
    expect(b.get("entry.1035839828")).toBe("Normal");
    expect(b.get("entry.800289173")).toBe("Within 7 days");
    expect(b.get("entry.2046634026")).toBe("website");
    expect(b.get("entry.645389533")).toBe("G123");
    expect(b.get("entry.1144445797")).toBe("");
  });
  it("treats a 302 from Google as success", async () => {
    const f = vi.fn(async () => new Response(null, { status: 302 }));
    expect((await handle(req(fields), env(), f)).status).toBe(200);
  });
  it("Google failure -> 502 with no body", async () => {
    for (const f of [vi.fn(async () => new Response("secret detail", { status: 500 })), vi.fn(async () => Promise.reject(new Error("net")))]) {
      const res = await handle(req(fields), env(), f);
      expect(res.status).toBe(502);
      expect(await res.text()).toBe("");
    }
  });
  it("bad phone -> 400 and no form call", async () => {
    const f = ok();
    for (const phone of ["12345", "98765432100", "abcdefghij", "", undefined]) {
      expect((await handle(req({ ...fields, phone }), env(), f)).status).toBe(400);
    }
    expect(f).not.toHaveBeenCalled();
  });
  it("accepts +91 / 91 / 0 prefixes, normalised to 10 digits", () => {
    expect(normalizePhone("+91 98765-43210")).toBe("9876543210");
    expect(normalizePhone("919876543210")).toBe("9876543210");
    expect(normalizePhone("09876543210")).toBe("9876543210");
  });
  it("wrong or missing origin -> 403, no CORS header, no form call, no rate-limit write", async () => {
    const f = ok();
    const e = env();
    for (const origin of ["https://evil.example", "https://housed.co.in", null]) {
      const res = await handle(req(fields, { origin }), e, f);
      expect(res.status).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(f).not.toHaveBeenCalled();
    expect(e.LEADS.store.size).toBe(0);
  });
  it("missing name -> 400", async () => {
    expect((await handle(req({ ...fields, name: " " }), env(), ok())).status).toBe(400);
  });
  it("rate limits at 10 per IP per hour, per IP", async () => {
    const e = env();
    const f = ok();
    for (let i = 0; i < 10; i++) expect((await handle(req(fields), e, f)).status).toBe(200);
    expect((await handle(req(fields), e, f)).status).toBe(429);
    expect((await handle(req(fields, { ip: "9.9.9.9" }), e, f)).status).toBe(200);
    expect(f).toHaveBeenCalledTimes(11);
  });
  it("fails open when KV is unavailable: the lead still goes through with CORS headers", async () => {
    const broken = { LEADS: { get: async () => { throw new Error("kv down"); }, put: async () => { throw new Error("kv down"); } } };
    const f = ok();
    const res = await handle(req(fields), broken, f);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("answers the CORS preflight for the allowed origin only", async () => {
    const pre = await handle(req(null, { method: "OPTIONS" }), env(), ok());
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect((await handle(req(null, { method: "OPTIONS", origin: "https://evil.example" }), env(), ok())).status).toBe(403);
  });
  it("leaves the Meta webhook route alone (POST / still needs a signature)", async () => {
    const res = await handle(new Request("https://x.workers.dev/", { method: "POST", body: "{}" }), { ...env(), APP_SECRET: "s" }, ok());
    expect(res.status).toBe(401);
  });
});

describe("gbraid / wbraid", () => {
  it("are logged in the audit record but not forwarded until Sys 1 has the fields", async () => {
    const e = env();
    const f = ok();
    expect((await handle(req({ ...fields, gbraid: "GB123", wbraid: "WB456" }), e, f)).status).toBe(200);
    const sent = new URLSearchParams(f.mock.calls[0][1].body);
    expect([...sent.values()]).not.toContain("GB123");
    expect([...sent.values()]).not.toContain("WB456");
    const [rec] = audits(e);
    expect(rec).toMatchObject({ gbraid: "GB123", wbraid: "WB456", braid_forwarded: [] });
  });
  it("are forwarded to the configured form entries once ENTRY_GBRAID / ENTRY_WBRAID are set", async () => {
    const e = { ...env(), ENTRY_GBRAID: "entry.111111", ENTRY_WBRAID: "entry.222222" };
    const f = ok();
    await handle(req({ ...fields, gbraid: "GB123", wbraid: "WB456" }), e, f);
    const sent = new URLSearchParams(f.mock.calls[0][1].body);
    expect(sent.get("entry.111111")).toBe("GB123");
    expect(sent.get("entry.222222")).toBe("WB456");
    expect(audits(e)[0].braid_forwarded).toEqual(["gbraid", "wbraid"]);
  });
  it("ignore a malformed entry variable instead of posting to a wrong field", async () => {
    const e = { ...env(), ENTRY_GBRAID: "not-an-entry", ENTRY_WBRAID: "entry.1; drop" };
    const f = ok();
    await handle(req({ ...fields, gbraid: "GB123" }), e, f);
    expect(f.mock.calls[0][1].body).not.toContain("GB123");
    expect(audits(e)[0].braid_forwarded).toEqual([]);
  });
});

describe("audit trail", () => {
  it("writes one record per request with the outcome, and no name, full phone or IP", async () => {
    const e = env();
    await handle(req(fields), e, ok());
    const [rec] = audits(e);
    expect(rec).toMatchObject({ outcome: "ok", status: 200, google_status: 200, phone_last4: "3210", property: "Infinity", owner: "Naresh", move_in: "Within 7 days", lead_source: "website", gclid: "G123" });
    const raw = [...e.LEADS.store].filter(([k]) => k.startsWith("audit:"))[0][1];
    expect(raw).not.toContain("Asha");
    expect(raw).not.toContain("9876543210");
    expect(raw).not.toContain("1.2.3.4");
    const key = [...e.LEADS.store.keys()].find((k) => k.startsWith("audit:"));
    expect(e.LEADS.opts.get(key).expirationTtl).toBe(90 * 24 * 60 * 60);
  });
  it("records each failure outcome", async () => {
    const cases = [
      [{ ...fields, phone: "123" }, ok(), "bad_phone", 400],
      [{ ...fields, name: " " }, ok(), "bad_name", 400],
      [fields, vi.fn(async () => new Response("", { status: 500 })), "google_rejected", 502],
      [fields, vi.fn(async () => Promise.reject(new Error("net"))), "google_error", 502],
    ];
    for (const [body, f, outcome, status] of cases) {
      const e = env();
      expect((await handle(req(body), e, f)).status).toBe(status);
      const recs = audits(e);
      expect(recs).toHaveLength(1);
      expect(recs[0]).toMatchObject({ outcome, status });
    }
  });
  it("records an unreadable body as bad_request", async () => {
    const e = env();
    const r = new Request("https://x.workers.dev/lead", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: "{not json" });
    expect((await handle(r, e, ok())).status).toBe(400);
    expect(audits(e)[0].outcome).toBe("bad_request");
  });
  it("does not record wrong-origin requests", async () => {
    const e = env();
    await handle(req(fields, { origin: "https://evil.example" }), e, ok());
    expect(audits(e)).toHaveLength(0);
  });
  it("records only the first rate-limited request per window, so a flood cannot burn the KV write quota", async () => {
    const e = env();
    const f = ok();
    for (let i = 0; i < 15; i++) await handle(req(fields), e, f);
    const recs = audits(e);
    expect(recs.filter((r) => r.outcome === "ok")).toHaveLength(10);
    expect(recs.filter((r) => r.outcome === "rate_limited")).toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(10);
  });
  it("a failing audit write never fails the lead", async () => {
    const kv = new FakeKV();
    const put = kv.put.bind(kv);
    kv.put = async (k, v, o) => {
      if (k.startsWith("audit:")) throw new Error("kv quota");
      return put(k, v, o);
    };
    const f = ok();
    const res = await handle(req(fields), { LEADS: kv, DRY_RUN: "true" }, f);
    expect(res.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("braid forwarding of empty values", () => {
  it("sends only the braid field that has a value", async () => {
    const e = { ...env(), ENTRY_GBRAID: "entry.111111", ENTRY_WBRAID: "entry.222222" };
    const f = ok();
    await handle(req({ ...fields, gbraid: "GB1" }), e, f);
    const sent = new URLSearchParams(f.mock.calls[0][1].body);
    expect(sent.get("entry.111111")).toBe("GB1");
    expect(sent.has("entry.222222")).toBe(false);
    expect(audits(e)[0].braid_forwarded).toEqual(["gbraid"]);
  });
  it("sends neither when both are empty", async () => {
    const e = { ...env(), ENTRY_GBRAID: "entry.111111", ENTRY_WBRAID: "entry.222222" };
    const f = ok();
    await handle(req(fields), e, f);
    const sent = new URLSearchParams(f.mock.calls[0][1].body);
    expect(sent.has("entry.111111") || sent.has("entry.222222")).toBe(false);
    expect(audits(e)[0].braid_forwarded).toEqual([]);
  });
});
