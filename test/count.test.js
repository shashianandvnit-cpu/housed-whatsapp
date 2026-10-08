import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src/index.js";

const ORIGIN = "https://www.housed.co.in";
const TOKEN = "summary-token-for-tests-0123456789abcdef";

class FakeKV {
  store = new Map(); // key -> { value, metadata, options }
  async get(k) { return this.store.get(k)?.value ?? null; }
  async put(k, v, o = {}) { this.store.set(k, { value: v, metadata: o.metadata, options: o }); }
  async list({ prefix = "", cursor, limit = 1000 } = {}) {
    const names = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = names.slice(start, start + limit);
    const done = start + limit >= names.length;
    return { keys: page.map((name) => ({ name, metadata: this.store.get(name).metadata })), list_complete: done, cursor: done ? undefined : String(start + limit) };
  }
}
const env = (extra = {}) => ({ LEADS: new FakeKV(), COUNT_SALT: "salt-for-tests", SUMMARY_TOKEN: TOKEN, ...extra });
const post = (qs, { origin = ORIGIN, ip = "203.0.113.7", ua = "Mozilla/5.0 (TestPhone) Secret-UA", body, type } = {}) =>
  new Request(`https://api.housed.co.in/c${qs}`, {
    method: "POST",
    headers: { ...(origin ? { origin } : {}), "cf-connecting-ip": ip, "user-agent": ua, ...(type ? { "content-type": type } : {}) },
    body,
  });
const keys = (e, prefix) => [...e.LEADS.store.keys()].filter((k) => k.startsWith(prefix));
const counters = (e) => Object.fromEntries(keys(e, "c:").map((k) => [k, Number(e.LEADS.store.get(k).value)]));

beforeEach(() => vi.useFakeTimers({ now: new Date("2026-10-05T04:00:00Z") })); // 09:30 IST on 5 Oct
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("POST /c", () => {
  it("returns 204 with no body and CORS for www, and counts one click under IST date, page and kind", async () => {
    const e = env();
    const res = await handle(post("?k=wa&p=pg-in-kharadi"), e);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(counters(e)).toEqual({ "c:2026-10-05:pg-in-kharadi:wa": 1 });
    await handle(post("?k=wa&p=pg-in-kharadi"), e);
    await handle(post("?k=call&p=pg-in-kharadi"), e);
    expect(counters(e)).toEqual({ "c:2026-10-05:pg-in-kharadi:wa": 2, "c:2026-10-05:pg-in-kharadi:call": 1 });
  });
  it("mirrors the count into KV metadata so the summary needs no per-key reads, and expires counters", async () => {
    const e = env();
    await handle(post("?k=call&p=faq"), e);
    const rec = e.LEADS.store.get("c:2026-10-05:faq:call");
    expect(rec.metadata).toEqual({ n: 1 });
    expect(rec.options.expirationTtl).toBeGreaterThan(90 * 86400);
  });
  it("uses the IST calendar day, not UTC", async () => {
    const e = env();
    vi.setSystemTime(new Date("2026-10-04T18:29:00Z")); // 23:59 IST on the 4th
    await handle(post("?k=wa&p=home", { ip: "198.51.100.1" }), e);
    vi.setSystemTime(new Date("2026-10-04T18:31:00Z")); // 00:01 IST on the 5th
    await handle(post("?k=wa&p=home", { ip: "198.51.100.2" }), e);
    expect(counters(e)).toEqual({ "c:2026-10-04:home:wa": 1, "c:2026-10-05:home:wa": 1 });
  });
  it("accepts every page in the allow list, and no other page", async () => {
    const e = env();
    const ok = ["home", "pg-in-kharadi", "girls-pg-in-viman-nagar", "pg-near-eon-it-park", "pg-near-symbiosis-viman-nagar", "ac-pg-in-kharadi", "working-women-pg-viman-nagar", "faq", "privacy", "terms", "rules", "404"];
    for (const [i, p] of ok.entries()) expect((await handle(post(`?k=wa&p=${p}`, { ip: `10.0.0.${i}` }), e)).status).toBe(204);
    expect(keys(e, "c:")).toHaveLength(12);
    for (const p of ["405", "evil", "../etc/passwd", "pg-in-kharadi%0Ax", "a".repeat(500), "", "PG-IN-KHARADI-2", "pg-near-eon", "ac-pg-in-kharad", "ac-pg-in-kharadi-2", "working-women", "working-women-pg-viman-nagar-2", "working-women-pg-viman-naga", "WORKING-WOMEN-PG-VIMAN-NAGAR-2"]) {
      const res = await handle(post(`?k=wa&p=${p}`, { ip: "10.9.9.9" }), e);
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    }
    expect(keys(e, "c:")).toHaveLength(12);
  });
  it("normalises a leading slash, case and the root path", async () => {
    const e = env();
    await handle(post("?k=wa&p=/pg-in-kharadi", { ip: "10.0.0.1" }), e);
    await handle(post("?k=WA&p=FAQ", { ip: "10.0.0.2" }), e);
    await handle(post("?k=call&p=/", { ip: "10.0.0.3" }), e);
    expect(Object.keys(counters(e)).sort()).toEqual(["c:2026-10-05:faq:wa", "c:2026-10-05:home:call", "c:2026-10-05:pg-in-kharadi:wa"]);
  });
  it("rejects any kind other than wa or call", async () => {
    const e = env();
    for (const k of ["sms", "", "wa,call", "call2"]) expect((await handle(post(`?k=${k}&p=faq`), e)).status).toBe(400);
    expect((await handle(post("?p=faq"), e)).status).toBe(400);
    expect(keys(e, "c:")).toHaveLength(0);
  });
  it("also reads k and p from a form body or a JSON body (query string wins)", async () => {
    const e = env();
    await handle(post("", { body: "k=wa&p=rules", type: "application/x-www-form-urlencoded", ip: "10.0.0.1" }), e);
    await handle(post("", { body: JSON.stringify({ k: "call", p: "terms" }), type: "application/json", ip: "10.0.0.2" }), e);
    await handle(post("", { body: "k=wa&p=text-plain", type: "text/plain", ip: "10.0.0.3" }), e);
    await handle(post("?k=wa&p=faq", { body: "k=call&p=terms", type: "application/x-www-form-urlencoded", ip: "10.0.0.4" }), e);
    expect(Object.keys(counters(e)).sort()).toEqual(["c:2026-10-05:faq:wa", "c:2026-10-05:rules:wa", "c:2026-10-05:terms:call"]);
  });
  it("answers 403 to any other origin or no origin, and touches nothing in KV", async () => {
    const e = env();
    for (const origin of ["https://evil.example", "https://housed.co.in", "http://www.housed.co.in", null]) {
      const res = await handle(post("?k=wa&p=faq", { origin }), e);
      expect(res.status).toBe(403);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(e.LEADS.store.size).toBe(0);
  });
  it("answers the CORS preflight for www only, and 405 for GET", async () => {
    const e = env();
    const pre = await handle(new Request("https://api.housed.co.in/c", { method: "OPTIONS", headers: { origin: ORIGIN } }), e);
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    expect((await handle(new Request("https://api.housed.co.in/c", { method: "OPTIONS", headers: { origin: "https://evil.example" } }), e)).status).toBe(403);
    expect((await handle(new Request("https://api.housed.co.in/c?k=wa&p=faq", { method: "GET", headers: { origin: ORIGIN } }), e)).status).toBe(405);
    expect(e.LEADS.store.size).toBe(0);
  });
});

describe("nothing per visitor is stored", () => {
  it("no key or value anywhere holds the IP, the user agent or the cf-ray, even in the rate-limit marker", async () => {
    const e = env();
    for (let i = 0; i < 3; i++) await handle(post("?k=wa&p=home", { ip: "203.0.113.7", ua: "Mozilla/5.0 (TestPhone) Secret-UA" }), e);
    const dump = JSON.stringify([...e.LEADS.store.entries()]);
    expect(dump).not.toContain("203.0.113.7");
    expect(dump).not.toContain("203.0.113");
    expect(dump).not.toContain("Secret-UA");
    expect(dump).not.toContain("TestPhone");
    expect(keys(e, "audit:")).toHaveLength(0);
  });
  it("logs nothing that identifies a visitor", async () => {
    const spies = ["log", "error", "warn", "info"].map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const e = env();
    e.LEADS.put = async () => { throw new Error("kv down"); };
    await handle(post("?k=wa&p=home"), e);
    const logged = spies.flatMap((s) => s.mock.calls).flat().map(String).join("\n");
    expect(logged).not.toContain("203.0.113.7");
    expect(logged).not.toContain("Secret-UA");
  });
  it("the limiter marker uses a salted hash that changes with the day and the salt", async () => {
    const a = env(); const b = env({ COUNT_SALT: "other-salt" });
    await handle(post("?k=wa&p=home"), a);
    await handle(post("?k=wa&p=home"), b);
    const ka = keys(a, "rlc:")[0]; const kb = keys(b, "rlc:")[0];
    expect(ka).toBeDefined();
    expect(ka).not.toBe(kb);
    vi.setSystemTime(new Date("2026-10-06T04:00:00Z"));
    const c = env();
    await handle(post("?k=wa&p=home"), c);
    expect(keys(c, "rlc:")[0]).not.toBe(ka);
    expect(a.LEADS.store.get(ka).options.expirationTtl).toBeLessThanOrEqual(3700);
  });
});

describe("rate limit, as on /lead", () => {
  it("allows 10 an hour per visitor, then 429 with no body and no count", async () => {
    const e = env();
    for (let i = 0; i < 10; i++) expect((await handle(post("?k=wa&p=home"), e)).status).toBe(204);
    const res = await handle(post("?k=wa&p=home"), e);
    expect(res.status).toBe(429);
    expect(await res.text()).toBe("");
    expect(counters(e)["c:2026-10-05:home:wa"]).toBe(10);
    expect((await handle(post("?k=wa&p=home", { ip: "198.51.100.99" }), e)).status).toBe(204);
  });
  it("is separate from the /lead limiter", async () => {
    const e = env();
    for (let i = 0; i < 12; i++) await handle(post("?k=wa&p=home"), e);
    expect(keys(e, "rl:")).toHaveLength(0);
  });
  it("fails open when KV is down: the click still answers 204", async () => {
    const e = env();
    e.LEADS.get = async () => { throw new Error("kv down"); };
    e.LEADS.put = async () => { throw new Error("kv down"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await handle(post("?k=wa&p=home"), e)).status).toBe(204);
  });
  it("without COUNT_SALT it counts but stores no limiter marker (never an unsalted IP hash)", async () => {
    const e = env({ COUNT_SALT: undefined });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await handle(post("?k=wa&p=home"), e)).status).toBe(204);
    expect(keys(e, "rlc:")).toHaveLength(0);
    expect(counters(e)["c:2026-10-05:home:wa"]).toBe(1);
  });
});

describe("GET /c/summary", () => {
  const get = (qs = "", token = TOKEN, extra = {}) =>
    new Request(`https://api.housed.co.in/c/summary${qs}`, { method: "GET", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra } });
  async function seed(e) {
    const put = (d, p, k, n) => e.LEADS.put(`c:${d}:${p}:${k}`, String(n), { metadata: { n } });
    await put("2026-10-05", "pg-in-kharadi", "wa", 4);
    await put("2026-10-05", "pg-in-kharadi", "call", 1);
    await put("2026-10-03", "faq", "wa", 2);
    await put("2026-09-28", "home", "wa", 9); // outside a 7-day window ending 5 Oct (window starts 29 Sep)
    await put("2026-09-29", "home", "call", 3);
  }
  it("needs the bearer token", async () => {
    const e = env();
    for (const req of [get("", null), get("", "wrong"), get("", TOKEN + "x"), new Request("https://api.housed.co.in/c/summary", { headers: { authorization: TOKEN } })]) {
      const res = await handle(req, e);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      expect(await res.text()).toBe("");
    }
  });
  it("answers 503 when the token secret is not configured, rather than letting anyone in", async () => {
    const e = env({ SUMMARY_TOKEN: undefined });
    expect((await handle(get(""), e)).status).toBe(503);
    expect((await handle(get("", ""), e)).status).toBe(503);
  });
  it("returns the counts for the last 7 IST days by default, as JSON that is never cached or CORS-exposed", async () => {
    const e = env(); await seed(e);
    const res = await handle(get(), e);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const j = await res.json();
    expect(j).toMatchObject({ days: 7, from: "2026-09-29", to: "2026-10-05", timezone: "Asia/Kolkata" });
    expect(j.counts["2026-10-05"]["pg-in-kharadi"]).toEqual({ wa: 4, call: 1 });
    expect(j.counts["2026-10-03"].faq).toEqual({ wa: 2, call: 0 });
    expect(j.counts["2026-09-29"].home).toEqual({ wa: 0, call: 3 });
    expect(j.counts["2026-09-28"]).toBeUndefined();
    expect(j.totals).toEqual({ wa: 6, call: 4, by_page: { "pg-in-kharadi": { wa: 4, call: 1 }, faq: { wa: 2, call: 0 }, home: { wa: 0, call: 3 } } });
  });
  it("honours days=1 and clamps nothing silently: bad values are 400, the maximum is 31", async () => {
    const e = env(); await seed(e);
    const one = await (await handle(get("?days=1"), e)).json();
    expect(one).toMatchObject({ days: 1, from: "2026-10-05", to: "2026-10-05" });
    expect(Object.keys(one.counts)).toEqual(["2026-10-05"]);
    for (const d of ["0", "-3", "abc", "1.5", "32", "999"]) expect((await handle(get(`?days=${d}`), e)).status).toBe(400);
    expect((await handle(get("?days=31"), e)).status).toBe(200);
  });
  it("reads every page of a long key list", async () => {
    const e = env();
    const pages = ["home", "pg-in-kharadi", "girls-pg-in-viman-nagar", "faq", "privacy", "terms", "rules"];
    for (let d = 0; d < 31; d++) {
      const date = new Date(Date.UTC(2026, 8, 5 + d)).toISOString().slice(0, 10); // 5 Sep .. 5 Oct
      for (const p of pages) for (const k of ["wa", "call"]) await e.LEADS.put(`c:${date}:${p}:${k}`, "1", { metadata: { n: 1 } });
    }
    const orig = e.LEADS.list.bind(e.LEADS);
    e.LEADS.list = (o) => orig({ ...o, limit: 100 }); // force several pages
    const j = await (await handle(get("?days=31"), e)).json();
    expect(j.totals.wa + j.totals.call).toBe(31 * 7 * 2);
  });
  it("does not list other KV keys and ignores malformed counter keys", async () => {
    const e = env(); await seed(e);
    await e.LEADS.put("lead:9876543210", "{}");
    await e.LEADS.put("c:2026-10-05:not-a-page:wa", "5", { metadata: { n: 5 } });
    await e.LEADS.put("c:2026-10-05:faq:email", "5", { metadata: { n: 5 } });
    await e.LEADS.put("c:2026-10-05:faq:wa", "x", { metadata: { n: "x" } });
    const j = await (await handle(get(), e)).json();
    expect(j.totals.wa + j.totals.call).toBe(10);
    expect(j.skipped).toBe(3);
  });
  it("is GET only", async () => {
    expect((await handle(new Request("https://api.housed.co.in/c/summary", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }), env())).status).toBe(405);
  });
  it("fails closed with 503 when KV cannot be listed", async () => {
    const e = env(); e.LEADS.list = async () => { throw new Error("kv down"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await handle(get(), e)).status).toBe(503);
  });
});

describe("cid: optional click id records", () => {
  const GCLID = "Cj0KCQjw-abc_123XYZ-0123456789abcdefghijklmnopqrstuvwxyz_ABCDEFGHIJKLMNOP";
  const cidKeys = (e) => keys(e, "cid:");
  const rec = (e, k) => JSON.parse(e.LEADS.store.get(k).value);

  it("a valid cid appends one record {date, page, kind, cid} with a 90-day TTL, and the counter still counts", async () => {
    const e = env();
    const res = await handle(post(`?k=wa&p=pg-in-kharadi&cid=${GCLID}`), e);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(counters(e)).toEqual({ "c:2026-10-05:pg-in-kharadi:wa": 1 });
    const [key] = cidKeys(e);
    expect(key).toMatch(/^cid:2026-10-05:[0-9a-f]{12}$/);
    expect(rec(e, key)).toEqual({ date: "2026-10-05", page: "pg-in-kharadi", kind: "wa", cid: GCLID });
    expect(e.LEADS.store.get(key).metadata).toEqual({ date: "2026-10-05", page: "pg-in-kharadi", kind: "wa", cid: GCLID });
    expect(e.LEADS.store.get(key).options.expirationTtl).toBe(90 * 24 * 60 * 60);
  });
  it("accepts click ids shaped like gclid, gbraid and wbraid, trimmed", async () => {
    const e = env();
    const ids = [GCLID, "0AAAAAA" + "b".repeat(60) + "-_", "EAIaIQobChMI_x-y_z-0123456789", "  WEBTEST10  "];
    for (const [i, cid] of ids.entries()) expect((await handle(post(`?k=call&p=faq&cid=${encodeURIComponent(cid)}`, { ip: `10.0.0.${i}` }), e)).status).toBe(204);
    expect(cidKeys(e).map((k) => rec(e, k).cid).sort()).toEqual([ids[0], ids[1], ids[2], "WEBTEST10"].sort());
  });
  it("ignores an invalid cid: the click is still counted, no record is written", async () => {
    const e = env();
    const bad = ["abc", "x".repeat(501), "a b c d e f", "x;drop table", "<script>alert(1)</script>", "caf%C3%A9-click-id", "%20%20%20", "a/b/c/d/e/f", "id=1&id=2&k=3", "a.b.c.d.e.f"];
    for (const [i, cid] of bad.entries()) expect((await handle(post(`?k=wa&p=faq&cid=${cid}`, { ip: `10.1.0.${i}` }), e)).status).toBe(204);
    expect(cidKeys(e)).toHaveLength(0);
    expect(counters(e)["c:2026-10-05:faq:wa"]).toBe(bad.length);
  });
  it("writes no record when there is no cid, or when the cid param is empty", async () => {
    const e = env();
    await handle(post("?k=wa&p=faq", { ip: "10.0.0.1" }), e);
    await handle(post("?k=wa&p=faq&cid=", { ip: "10.0.0.2" }), e);
    expect(cidKeys(e)).toHaveLength(0);
  });
  it("reads cid from a form, JSON or text/plain body when the query string does not carry it", async () => {
    const e = env();
    await handle(post("?k=wa&p=faq", { body: `cid=${GCLID}`, type: "application/x-www-form-urlencoded", ip: "10.0.0.1" }), e);
    await handle(post("", { body: JSON.stringify({ k: "call", p: "terms", cid: "WEBTEST_JSON" }), type: "application/json", ip: "10.0.0.2" }), e);
    await handle(post("", { body: "k=wa&p=rules&cid=WEBTEST_PLAIN", type: "text/plain;charset=UTF-8", ip: "10.0.0.3" }), e);
    await handle(post("?k=wa&p=home&cid=FROM_QUERY", { body: "cid=FROM_BODY", type: "text/plain", ip: "10.0.0.4" }), e);
    expect(cidKeys(e).map((k) => rec(e, k).cid).sort()).toEqual([GCLID, "FROM_QUERY", "WEBTEST_JSON", "WEBTEST_PLAIN"].sort());
  });
  it("every tap with a cid is its own record (repeat taps are not merged)", async () => {
    const e = env();
    await handle(post("?k=wa&p=faq&cid=WEBTEST10"), e);
    await handle(post("?k=wa&p=faq&cid=WEBTEST10"), e);
    expect(cidKeys(e)).toHaveLength(2);
    expect(counters(e)["c:2026-10-05:faq:wa"]).toBe(2);
  });
  it("stores no IP, user agent or time of day in a record or its key", async () => {
    const e = env();
    vi.setSystemTime(new Date("2026-10-05T11:11:11.111Z"));
    await handle(post("?k=wa&p=faq&cid=WEBTEST10", { ip: "203.0.113.7", ua: "Mozilla/5.0 (TestPhone) Secret-UA" }), e);
    const dump = JSON.stringify([...e.LEADS.store.entries()].filter(([k]) => k.startsWith("cid:")));
    for (const bad of ["203.0.113", "Secret-UA", "TestPhone", "11:11", "111Z", "1791"]) expect(dump).not.toContain(bad);
    expect(Object.keys(rec(e, cidKeys(e)[0])).sort()).toEqual(["cid", "date", "kind", "page"]);
  });
  it("a failing record write never fails or un-counts the click", async () => {
    const e = env();
    const put = e.LEADS.put.bind(e.LEADS);
    e.LEADS.put = async (k, v, o) => { if (k.startsWith("cid:")) throw new Error("kv quota"); return put(k, v, o); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await handle(post("?k=wa&p=faq&cid=WEBTEST10"), e)).status).toBe(204);
    expect(counters(e)["c:2026-10-05:faq:wa"]).toBe(1);
  });
  it("writes no record for a rate-limited tap, a wrong origin, a bad page or a bad kind", async () => {
    const e = env();
    for (let i = 0; i < 10; i++) await handle(post("?k=wa&p=faq&cid=WEBTEST10"), e);
    expect((await handle(post("?k=wa&p=faq&cid=WEBTEST10"), e)).status).toBe(429);
    expect(cidKeys(e)).toHaveLength(10);
    const f = env();
    await handle(post("?k=wa&p=faq&cid=WEBTEST10", { origin: "https://evil.example" }), f);
    await handle(post("?k=wa&p=nope&cid=WEBTEST10", { ip: "10.2.0.1" }), f);
    await handle(post("?k=sms&p=faq&cid=WEBTEST10", { ip: "10.2.0.2" }), f);
    expect(f.LEADS.store.size).toBe(0 + keys(f, "rlc:").length);
    expect(cidKeys(f)).toHaveLength(0);
  });
  it("leaves the pre-existing counter list and summary counts unaffected by cid keys", async () => {
    const e = env();
    await handle(post("?k=wa&p=faq&cid=WEBTEST10"), e);
    expect(keys(e, "c:")).toEqual(["c:2026-10-05:faq:wa"]);
  });
});

describe("GET /c/summary also returns the cid records", () => {
  const get = (qs = "") => new Request(`https://api.housed.co.in/c/summary${qs}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const put = (e, key, r, extra = {}) => e.LEADS.put(key, JSON.stringify(r), { metadata: r, ...extra });
  const R = (date, page, kind, cid) => ({ date, page, kind, cid });

  it("lists the records inside the window, sorted, with a count", async () => {
    const e = env();
    await put(e, "cid:2026-10-05:aaaaaaaaaaaa", R("2026-10-05", "pg-in-kharadi", "wa", "ZZZ111"));
    await put(e, "cid:2026-10-05:bbbbbbbbbbbb", R("2026-10-05", "faq", "call", "AAA111"));
    await put(e, "cid:2026-10-03:cccccccccccc", R("2026-10-03", "home", "wa", "MID111"));
    await put(e, "cid:2026-09-28:dddddddddddd", R("2026-09-28", "home", "wa", "OLD111")); // outside the 7-day window
    const j = await (await handle(get(), e)).json();
    expect(j.cids).toEqual([R("2026-10-03", "home", "wa", "MID111"), R("2026-10-05", "faq", "call", "AAA111"), R("2026-10-05", "pg-in-kharadi", "wa", "ZZZ111")]);
    expect(j.cid_count).toBe(3);
    expect(j.cids_truncated).toBe(false);
  });
  it("returns an empty list when there are none, and keeps the counter fields as before", async () => {
    const e = env();
    await e.LEADS.put("c:2026-10-05:faq:wa", "2", { metadata: { n: 2 } });
    const j = await (await handle(get(), e)).json();
    expect(j.cids).toEqual([]);
    expect(j.cid_count).toBe(0);
    expect(j.totals.wa).toBe(2);
    expect(j.counts["2026-10-05"].faq).toEqual({ wa: 2, call: 0 });
  });
  it("honours days for the records too", async () => {
    const e = env();
    await put(e, "cid:2026-10-05:aaaaaaaaaaaa", R("2026-10-05", "faq", "wa", "TODAY1"));
    await put(e, "cid:2026-10-04:bbbbbbbbbbbb", R("2026-10-04", "faq", "wa", "YEST01"));
    expect((await (await handle(get("?days=1"), e)).json()).cids.map((r) => r.cid)).toEqual(["TODAY1"]);
    expect((await (await handle(get("?days=2"), e)).json()).cids.map((r) => r.cid)).toEqual(["YEST01", "TODAY1"]);
  });
  it("skips malformed records and counts them, including a record whose date disagrees with its key", async () => {
    const e = env();
    await put(e, "cid:2026-10-05:aaaaaaaaaaaa", R("2026-10-05", "faq", "wa", "GOOD01"));
    await put(e, "cid:2026-10-05:bbbbbbbbbbbb", R("2026-10-05", "not-a-page", "wa", "BAD001"));
    await put(e, "cid:2026-10-05:cccccccccccc", R("2026-10-05", "faq", "sms", "BAD002"));
    await put(e, "cid:2026-10-05:dddddddddddd", R("2026-10-05", "faq", "wa", "bad cid"));
    await put(e, "cid:2026-10-05:eeeeeeeeeeee", R("2026-10-04", "faq", "wa", "BAD003"));
    await e.LEADS.put("cid:2026-10-05:ffffffffffff", "x"); // no metadata
    const j = await (await handle(get(), e)).json();
    expect(j.cids).toEqual([R("2026-10-05", "faq", "wa", "GOOD01")]);
    expect(j.skipped).toBe(5);
  });
  it("caps the list at 5000 records and says so", async () => {
    const e = env();
    for (let i = 0; i < 5001; i++) await put(e, `cid:2026-10-05:${String(i).padStart(12, "0")}`, R("2026-10-05", "faq", "wa", `ID${String(i).padStart(6, "0")}`));
    const j = await (await handle(get(), e)).json();
    expect(j.cids).toHaveLength(5000);
    expect(j.cid_count).toBe(5001);
    expect(j.cids_truncated).toBe(true);
  });
  it("fails closed with 503 when listing the records fails, and still needs the token", async () => {
    const e = env();
    const list = e.LEADS.list.bind(e.LEADS);
    e.LEADS.list = async (o) => { if (o.prefix === "cid:") throw new Error("kv down"); return list(o); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await handle(get(), e)).status).toBe(503);
    expect((await handle(new Request("https://api.housed.co.in/c/summary"), env())).status).toBe(401);
  });
});

describe("summary counts every allowed page, including slugs with digits", () => {
  it("reports the 404 page, the AC page and the working-women page in the counts and totals", async () => {
    const e = env();
    const pages = ["home", "pg-in-kharadi", "girls-pg-in-viman-nagar", "pg-near-eon-it-park", "pg-near-symbiosis-viman-nagar", "ac-pg-in-kharadi", "working-women-pg-viman-nagar", "faq", "privacy", "terms", "rules", "404"];
    for (const [i, p] of pages.entries()) expect((await handle(post(`?k=wa&p=${p}`, { ip: `10.7.0.${i}` }), e)).status).toBe(204);
    const j = await (await handle(new Request("https://api.housed.co.in/c/summary", { headers: { authorization: `Bearer ${TOKEN}` } }), e)).json();
    expect(Object.keys(j.counts["2026-10-05"]).sort()).toEqual([...pages].sort());
    expect(j.totals.wa).toBe(12);
    expect(j.totals.by_page["404"]).toEqual({ wa: 1, call: 0 });
    expect(j.skipped).toBe(0);
  });
});

