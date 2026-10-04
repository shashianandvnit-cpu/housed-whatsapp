import { afterEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src/index.js";
import { formatLostLead } from "../src/alert.js";

const ORIGIN = "https://www.housed.co.in";
const TOKEN = "123456:SECRET-TOKEN-VALUE";

class FakeKV {
  store = new Map();
  async get(k) { return this.store.get(k) ?? null; }
  async put(k, v) { this.store.set(k, v); }
}
const env = (extra = {}) => ({ LEADS: new FakeKV(), DRY_RUN: "true", TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "5471104378", GOOGLE_TIMEOUT_MS: "40", TELEGRAM_TIMEOUT_MS: "40", ...extra });
const fields = { name: "Asha  Rao", phone: "9876543210", property: "Infinity", owner: "Naresh", lead_type: "Normal", move_in: "Within 7 days", lead_source: "website", gclid: "G123", gbraid: "GB9", wbraid: "", ctwa_clid: "" };
const req = (body = fields) => new Request("https://x.workers.dev/lead", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": "1.2.3.4" }, body: JSON.stringify(body) });

// A fetch that sends Google a chosen answer and records Telegram calls separately.
function router({ google, telegram = async () => new Response("{}", { status: 200 }) }) {
  const calls = { google: 0, telegram: [] };
  const f = vi.fn(async (url, opts) => {
    if (String(url).startsWith("https://api.telegram.org/")) {
      calls.telegram.push({ url: String(url), body: JSON.parse(opts.body) });
      return telegram(url, opts);
    }
    calls.google += 1;
    return google(url, opts);
  });
  return { f, calls };
}
const hangUntilAborted = (url, opts) => new Promise((_, rej) => opts.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));

afterEach(() => vi.restoreAllMocks());

describe("lost-lead Telegram alert", () => {
  it("fires once on a non-200 from Google with name, full phone, property and click ids", async () => {
    const { f, calls } = router({ google: async () => new Response("", { status: 500 }) });
    const res = await handle(req(), env(), f);
    expect(res.status).toBe(502);
    expect(calls.telegram).toHaveLength(1);
    const t = calls.telegram[0];
    expect(t.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(t.body.chat_id).toBe("5471104378");
    expect(t.body.text).toContain("Google Form answered HTTP 500");
    expect(t.body.text).toContain("Asha Rao | 9876543210 | Infinity");
    expect(t.body.text).toContain("gclid=G123 gbraid=GB9");
    expect(t.body.text).not.toContain("wbraid=");
    expect(t.body.text).not.toContain("\n");
  });
  it("fires on a Google 400, a network error and a timeout", async () => {
    for (const [google, reason] of [
      [async () => new Response("", { status: 400 }), "HTTP 400"],
      [async () => { throw new TypeError("net down"); }, "request failed"],
      [hangUntilAborted, "timed out"],
    ]) {
      const { f, calls } = router({ google });
      const res = await handle(req(), env(), f);
      expect(res.status).toBe(502);
      expect(calls.telegram).toHaveLength(1);
      expect(calls.telegram[0].body.text).toContain(reason);
    }
  });
  it("does not fire on success, a 302, or a bad phone", async () => {
    for (const [body, status] of [[fields, 200], [fields, 302], [{ ...fields, phone: "123" }, 200]]) {
      const { f, calls } = router({ google: async () => new Response("", { status }) });
      await handle(req(body), env(), f);
      expect(calls.telegram).toHaveLength(0);
    }
  });
  it("sends one line per phone per hour even if the visitor resubmits", async () => {
    const e = env();
    const { f, calls } = router({ google: async () => new Response("", { status: 500 }) });
    await handle(req(), e, f);
    await handle(req(), e, f);
    expect(calls.google).toBe(2);
    expect(calls.telegram).toHaveLength(1);
  });
  it("never logs the token, even when Telegram fails in different ways", async () => {
    const spies = ["log", "error", "warn", "info"].map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    for (const telegram of [
      async () => new Response("", { status: 401 }),
      async () => { throw new Error(`fetch failed for https://api.telegram.org/bot${TOKEN}/sendMessage`); },
      hangUntilAborted,
    ]) {
      const { f } = router({ google: async () => new Response("", { status: 500 }), telegram });
      const res = await handle(req(), env(), f);
      expect(res.status).toBe(502);
    }
    const logged = spies.flatMap((s) => s.mock.calls).flat().map(String).join("\n");
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain("SECRET-TOKEN-VALUE");
  });
  it("a Telegram failure never changes the answer to the visitor and does not touch the audit record", async () => {
    const e = env();
    const { f } = router({ google: async () => new Response("", { status: 500 }), telegram: async () => { throw new Error("boom"); } });
    const res = await handle(req(), e, f);
    expect(res.status).toBe(502);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const rec = JSON.parse([...e.LEADS.store].find(([k]) => k.startsWith("audit:"))[1]);
    expect(rec).toMatchObject({ outcome: "google_rejected", status: 502, google_status: 500 });
    expect(Object.keys(rec)).not.toContain("telegram");
  });
  it("without the Telegram secrets it logs that and still answers 502", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { f, calls } = router({ google: async () => new Response("", { status: 500 }) });
    const res = await handle(req(), env({ TELEGRAM_BOT_TOKEN: undefined }), f);
    expect(res.status).toBe(502);
    expect(calls.telegram).toHaveLength(0);
    expect(err.mock.calls.flat().join(" ")).toContain("Telegram secrets are not configured");
  });
  it("an unreadable KV does not block the alert", async () => {
    const e = env();
    e.LEADS.get = async () => { throw new Error("kv down"); };
    e.LEADS.put = async () => { throw new Error("kv down"); };
    const { f, calls } = router({ google: async () => new Response("", { status: 500 }) });
    expect((await handle(req(), e, f)).status).toBe(502);
    expect(calls.telegram).toHaveLength(1);
  });
  it("formats an empty-click-id lead on one line", () => {
    const text = formatLostLead({ name: "A\nB", phone: "9", property: "", owner: "", move_in: "", gclid: "", gbraid: "", wbraid: "", ctwa_clid: "" }, "x");
    expect(text).toContain("no click id");
    expect(text).toContain("no property");
    expect(text).not.toContain("\n");
  });
});

describe("alert limits", () => {
  it("a failed send is retried on the next attempt, not suppressed for the hour", async () => {
    const e = env();
    let n = 0;
    const { f, calls } = router({ google: async () => new Response("", { status: 500 }), telegram: async () => (++n === 1 ? new Response("", { status: 502 }) : new Response("{}", { status: 200 })) });
    await handle(req(), e, f);
    await handle(req(), e, f);
    expect(calls.telegram).toHaveLength(2);
    await handle(req(), e, f); // delivered once already: now suppressed
    expect(calls.telegram).toHaveLength(2);
  });
  it("caps alerts per hour at 20, with one final notice line", async () => {
    const e = env();
    const { f, calls } = router({ google: async () => new Response("", { status: 500 }) });
    for (let i = 0; i < 30; i++) {
      const r = new Request("https://x.workers.dev/lead", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": `10.0.0.${i}` }, body: JSON.stringify({ ...fields, phone: `98765432${String(i).padStart(2, "0")}` }) });
      await handle(r, e, f);
    }
    expect(calls.telegram).toHaveLength(21);
    expect(calls.telegram.slice(0, 20).every((c) => c.body.text.startsWith("LEAD NOT SAVED"))).toBe(true);
    expect(calls.telegram[20].body.text).toContain("More than 20 lost-lead alerts this hour");
  });
});

