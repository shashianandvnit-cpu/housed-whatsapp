import { describe, expect, it, vi } from "vitest";
import { handle } from "../src/index.js";
import { normalizePhone } from "../src/lead.js";
import { FORM_URL } from "../src/lib.js";

const ORIGIN = "https://www.housed.co.in";

class FakeKV {
  store = new Map();
  async get(k) {
    return this.store.get(k) ?? null;
  }
  async put(k, v) {
    this.store.set(k, v);
  }
}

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
