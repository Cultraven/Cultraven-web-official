// @vitest-environment node
/**
 * Step 1 tests: the ShipMaxx client against a FAKE ShipMaxx (no network, no database, no real account).
 * Each test is a real situation from the rules file: login, token sharing, 401, 429, timeouts, limits, secrets.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createShipmaxxClient, SLOT_INTERVAL_MS } from "./client";
import { ShipmaxxError, explainBody, maskPii } from "./errors";
import { getShipmaxxConfig, parseBaseUrl } from "./config";
import { createMemoryStore } from "./state-store";

const PASSWORD = "p@ss-SECRET-123";
const EMAIL = "owner@cultraven.test";
const cfg = () => ({ baseUrl: "https://appapi.shipmaxx360.com/external/v1", email: EMAIL, password: PASSWORD });

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const makeJwt = (expSec: number, n: number) => `${b64({ alg: "HS256" })}.${b64({ exp: expSec, n })}.sig${n}`;

type Handler = (url: URL, init: RequestInit, call: number) => Response | Promise<Response> | "timeout" | "network";
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function setup(handler?: Handler, opts: { startMs?: number } = {}) {
  const clock = { t: opts.startMs ?? 1_800_000_000_000 };
  const store = createMemoryStore();
  const slots: number[] = []; // when each request's turn starts (virtual time)
  const realReserve = store.reserveSlot.bind(store);
  store.reserveSlot = async (interval, at) => { const wait = await realReserve(interval, at); slots.push(at + wait); return wait; };
  const calls: { path: string; method: string; headers: Record<string, string>; at: number; body?: string; redirect?: string }[] = [];
  let logins = 0;
  let nonLogin = 0;
  const alerts: string[] = [];
  const secret = (p: string) => `enc(${p})`;
  const fetchImpl = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/external/v1", "");
    calls.push({ path, method: init.method ?? "GET", headers: { ...(init.headers as Record<string, string>) }, at: clock.t, body: typeof init.body === "string" ? init.body : undefined, redirect: init.redirect });
    if (path === "/auth/login") {
      logins++;
      const body = JSON.parse(String(init.body));
      if (body.password !== PASSWORD) return json(401, { detail: "Invalid credentials" });
      return json(200, { access_token: makeJwt(Math.floor(clock.t / 1000) + 24 * 3600, logins), token_type: "bearer" });
    }
    nonLogin++;
    const r = handler ? await handler(url, init, nonLogin) : json(200, { ok: true });
    if (r === "timeout") { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
    if (r === "network") throw new TypeError("fetch failed");
    return r;
  }) as unknown as typeof fetch;
  const client = createShipmaxxClient({
    config: cfg, store, fetchImpl,
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
    random: () => 0,
    encrypt: secret, decrypt: (e) => (e.startsWith("enc(") ? e.slice(4, -1) : null),
    alert: async (k, text) => { alerts.push(`${k}: ${text}`); },
    log: () => undefined,
  });
  return { client, store, clock, calls, slots, alerts, logins: () => logins, nonLogin: () => nonLogin };
}

describe("config", () => {
  it("accepts only https, the two documented hosts and /external/v1", () => {
    expect(parseBaseUrl("https://appapi.shipmaxx360.com/external/v1/")).toBe("https://appapi.shipmaxx360.com/external/v1");
    expect(parseBaseUrl("https://appapi.losung360.com/external/v1")).toBe("https://appapi.losung360.com/external/v1");
    expect(() => parseBaseUrl("http://appapi.shipmaxx360.com/external/v1")).toThrow(ShipmaxxError);
    expect(() => parseBaseUrl("https://evil.example.com/external/v1")).toThrow(/host must be/);
    expect(() => parseBaseUrl("https://appapi.shipmaxx360.com.evil.com/external/v1")).toThrow(ShipmaxxError);
    expect(() => parseBaseUrl("https://user:pw@appapi.shipmaxx360.com/external/v1")).toThrow(ShipmaxxError);
    expect(() => parseBaseUrl("https://appapi.shipmaxx360.com/other")).toThrow(/external\/v1/);
    expect(() => parseBaseUrl("not a url")).toThrow(ShipmaxxError);
  });

  it("names missing settings but never prints values", () => {
    let msg = "";
    try { getShipmaxxConfig({ SHIPMAXX_EMAIL: "a@b.co" } as any); } catch (e: any) { msg = e.message; }
    expect(msg).toContain("SHIPMAXX_BASE_URL");
    expect(msg).toContain("SHIPMAXX_PASSWORD");
    expect(msg).not.toContain("a@b.co");
    expect(getShipmaxxConfig({ SHIPMAXX_BASE_URL: "https://appapi.shipmaxx360.com/external/v1", SHIPMAXX_EMAIL: "a@b.co", SHIPMAXX_PASSWORD: "x" } as any).password).toBe("x");
  });
});

describe("login and token sharing", () => {
  it("logs in once, then reuses the token", async () => {
    const s = setup();
    await s.client.request({ path: "/warehouses" });
    await s.client.request({ path: "/warehouses" });
    await s.client.request({ path: "/warehouses" });
    expect(s.logins()).toBe(1);
    expect(s.calls.filter((c) => c.path === "/warehouses").every((c) => /^Bearer eyJ/.test(c.headers.Authorization))).toBe(true);
  });

  it("many requests at once still produce exactly one login (shared lock)", async () => {
    const s = setup();
    await Promise.all(Array.from({ length: 6 }, () => s.client.request({ path: "/warehouses" })));
    expect(s.logins()).toBe(1);
    expect(s.nonLogin()).toBe(6);
  });

  it("stores the token encrypted, never in plain text", async () => {
    const s = setup();
    await s.client.request({ path: "/warehouses" });
    const rec = await s.store.getToken();
    expect(rec!.enc.startsWith("enc(")).toBe(true);
    expect(JSON.stringify(s.store._dump())).not.toMatch(/"token":"eyJ/);
  });

  it("logs in again before the 24 hours end (under 1 hour left)", async () => {
    const s = setup();
    await s.client.request({ path: "/warehouses" });
    s.clock.t += 23.5 * 3_600_000; // 30 minutes left
    await s.client.request({ path: "/warehouses" });
    expect(s.logins()).toBe(2);
  });

  it("wrong password: clear message, admin alert, and the password is nowhere in the error", async () => {
    const s = setup();
    const bad = createShipmaxxClient({ config: () => ({ ...cfg(), password: "wrong-pass-999" }), store: s.store, fetchImpl: (async (i: any, init: any) => { s.calls.push({ path: "login", method: "POST", headers: {}, at: 0 }); return json(401, { detail: "Invalid credentials" }); }) as any, now: () => s.clock.t, sleep: async () => undefined, alert: async (k, t) => { s.alerts.push(`${k}: ${t}`); }, encrypt: (p) => p, decrypt: (e) => e, log: () => undefined });
    const err: any = await bad.request({ path: "/warehouses" }).catch((e) => e);
    expect(err).toBeInstanceOf(ShipmaxxError);
    expect(err.kind).toBe("auth");
    expect(err.alert).toBe(true);
    expect(`${err.message} ${err.detail ?? ""}`).not.toContain("wrong-pass-999");
    expect(s.alerts.length).toBe(1);
  });

  it("never exceeds 2 logins per 10 minutes", async () => {
    const s = setup();
    await s.client.request({ path: "/warehouses" }); // login 1
    await s.client.forgetToken();
    await s.client.request({ path: "/warehouses" }); // login 2
    await s.client.forgetToken();
    const err: any = await s.client.request({ path: "/warehouses" }).catch((e) => e); // would be login 3
    expect(err.kind).toBe("rate_limit");
    expect(err.alert).toBe(true);
    expect(s.logins()).toBe(2); // the third login was not even attempted
    s.clock.t += 10 * 60_000 + 1000; // after the window it works again
    await s.client.request({ path: "/warehouses" });
    expect(s.logins()).toBe(3);
  });

  it("a 429 on login pauses logins for 10 minutes", async () => {
    const s = setup();
    const c = createShipmaxxClient({ config: cfg, store: s.store, fetchImpl: (async () => json(429, { detail: "Rate limit exceeded" })) as any, now: () => s.clock.t, sleep: async (ms) => { s.clock.t += ms; }, encrypt: (p) => p, decrypt: (e) => e, log: () => undefined });
    const e1: any = await c.request({ path: "/warehouses" }).catch((e) => e);
    expect(e1.kind).toBe("rate_limit");
    const st = await s.store.loginState(s.clock.t, 600_000);
    expect(st.blockedUntil).toBeGreaterThan(s.clock.t);
  });
});

describe("401 handling", () => {
  it("one 401: logs in again once and the retry succeeds", async () => {
    const s = setup((url, init, n) => (n === 1 ? json(401, { detail: "Token expired" }) : json(200, { ok: true })));
    const r = await s.client.request({ path: "/warehouses" });
    expect(r.status).toBe(200);
    expect(s.logins()).toBe(2);
    expect(s.nonLogin()).toBe(2);
  });

  it("two 401 in a row: stops, alerts, no endless loop", async () => {
    const s = setup(() => json(401, { detail: "nope" }));
    const err: any = await s.client.request({ path: "/warehouses" }).catch((e) => e);
    expect(err.kind).toBe("auth");
    expect(err.alert).toBe(true);
    expect(s.nonLogin()).toBe(2);
    expect(s.logins()).toBe(2);
    expect(s.alerts.length).toBe(1);
  });
});

describe("rate limits and the 2-per-second rule", () => {
  it("429: waits longer each time, then succeeds", async () => {
    const s = setup((u, i, n) => (n <= 2 ? json(429, { detail: "Rate limit exceeded" }) : json(200, { ok: true })));
    const t0 = s.clock.t;
    const r = await s.client.request({ path: "/orders" });
    expect(r.status).toBe(200);
    expect(s.nonLogin()).toBe(3);
    expect(s.clock.t - t0).toBeGreaterThanOrEqual(1000 + 2000); // 1 s, then 2 s
  });

  it("429 forever: gives up after 3 retries with a clear error", async () => {
    const s = setup(() => json(429, { detail: "Rate limit exceeded" }));
    const err: any = await s.client.request({ path: "/orders" }).catch((e) => e);
    expect(err.kind).toBe("rate_limit");
    expect(s.nonLogin()).toBe(4);
  });

  it("a 429 on a WRITE is retried (it was not processed)", async () => {
    const s = setup((u, i, n) => (n === 1 ? json(429, {}) : json(202, { status: "success" })));
    const r = await s.client.request({ method: "POST", path: "/orders/create", json: { x: 1 } });
    expect(r.status).toBe(202);
    expect(s.nonLogin()).toBe(2);
  });

  it("every call gets its own slot, at least one interval apart, even when fired together", async () => {
    const s = setup();
    await Promise.all(Array.from({ length: 5 }, () => s.client.request({ path: "/warehouses" })));
    const slots = [...s.slots].sort((a, b) => a - b);
    expect(slots.length).toBe(6); // 1 login + 5 calls
    for (let i = 1; i < slots.length; i++) expect(slots[i] - slots[i - 1]).toBeGreaterThanOrEqual(SLOT_INTERVAL_MS);
    // never more than 2 requests inside any one second
    for (let i = 2; i < slots.length; i++) expect(slots[i] - slots[i - 2]).toBeGreaterThanOrEqual(1000);
  });

  it("a very long queue fails fast instead of piling up", async () => {
    const s = setup();
    const heavy = createShipmaxxClient({ config: cfg, store: { ...s.store, reserveSlot: async () => 60_000 } as any, fetchImpl: (async () => json(200, {})) as any, now: () => s.clock.t, sleep: async () => undefined, encrypt: (p) => p, decrypt: (e) => e, log: () => undefined });
    const err: any = await heavy.request({ path: "/warehouses" }).catch((e) => e);
    expect(err.kind).toBe("rate_limit");
  });
});

describe("timeouts, server errors and 'did it go through?'", () => {
  it("a WRITE that times out is NOT retried and is marked outcomeUnknown", async () => {
    const s = setup(() => "timeout");
    const err: any = await s.client.request({ method: "POST", path: "/shipping/create-shipment", json: { order_id: "1" } }).catch((e) => e);
    expect(err.kind).toBe("timeout");
    expect(err.outcomeUnknown).toBe(true);
    expect(s.nonLogin()).toBe(1);
  });

  it("a WRITE that loses the connection is NOT retried either", async () => {
    const s = setup(() => "network");
    const err: any = await s.client.request({ method: "POST", path: "/orders/create", json: {} }).catch((e) => e);
    expect(err.kind).toBe("network");
    expect(err.outcomeUnknown).toBe(true);
    expect(s.nonLogin()).toBe(1);
  });

  it("a WRITE that gets a 500 is NOT retried and is marked outcomeUnknown", async () => {
    const s = setup(() => json(500, { detail: "boom" }));
    const err: any = await s.client.request({ method: "POST", path: "/shipping/create-shipment", json: {} }).catch((e) => e);
    expect(err.kind).toBe("server");
    expect(err.outcomeUnknown).toBe(true);
    expect(s.nonLogin()).toBe(1);
  });

  it("a READ that times out is retried (twice at most) and can succeed", async () => {
    const s = setup((u, i, n) => (n < 3 ? "timeout" : json(200, { ok: 1 })));
    const r = await s.client.request({ path: "/orders/5" });
    expect(r.status).toBe(200);
    expect(s.nonLogin()).toBe(3);
  });

  it("a READ that keeps failing stops after the retries", async () => {
    const s = setup(() => json(503, {}));
    const err: any = await s.client.request({ path: "/orders/5" }).catch((e) => e);
    expect(err.kind).toBe("server");
    expect(err.outcomeUnknown).toBe(false);
    expect(s.nonLogin()).toBe(3);
  });

  it.each([
    [400, "business"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [422, "validation"],
  ] as const)("%i is shown to the admin and never retried", async (status, kind) => {
    const s = setup(() => json(status, { detail: "reason here" }));
    const err: any = await s.client.request({ method: "POST", path: "/shipping/create-shipment", json: {} }).catch((e) => e);
    expect(err.kind).toBe(kind);
    expect(err.status).toBe(status);
    expect(err.detail).toContain("reason here");
    expect(err.outcomeUnknown).toBe(false);
    expect(s.nonLogin()).toBe(1);
  });

  it("an HTML page instead of JSON is a bad_response, not data", async () => {
    const s = setup(() => new Response("<html>maintenance</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const err: any = await s.client.request({ path: "/orders" }).catch((e) => e);
    expect(err.kind).toBe("bad_response");
  });

  it("binary downloads return the bytes and the content type (so HTML fallbacks can be spotted)", async () => {
    const pdf = new Response(Buffer.from("%PDF-1.4 test"), { status: 200, headers: { "content-type": "application/pdf" } });
    const s = setup(() => pdf);
    const r = await s.client.request<Buffer>({ path: "/shipping/download-label", query: { awb: "123" }, expect: "binary" });
    expect(Buffer.isBuffer(r.data)).toBe(true);
    expect(r.contentType).toBe("application/pdf");
    const s2 = setup(() => new Response("<html>fallback</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const r2 = await s2.client.request<Buffer>({ path: "/invoice/order/1", expect: "binary" });
    expect(r2.contentType).toContain("text/html"); // the caller must check, as the docs warn
  });
});

describe("safety of what we send and show", () => {
  it("refuses paths that could steer the call elsewhere", async () => {
    const s = setup();
    for (const p of ["https://evil.example.com/x", "//evil.example.com", "/../secret", "/a/../b", "relative", "/a b"]) {
      const err: any = await s.client.request({ path: p }).catch((e) => e);
      expect(err).toBeInstanceOf(ShipmaxxError);
    }
    expect(s.calls.length).toBe(0);
  });

  it("refuses redirects and sends the token only as a Bearer header", async () => {
    const s = setup();
    await s.client.request({ path: "/warehouses", query: { status: 1 } });
    const c = s.calls.find((x) => x.path === "/warehouses")!;
    expect(c.redirect).toBe("error");
    expect(Object.keys(c.headers).filter((k) => /token|key|secret/i.test(k))).toEqual([]);
  });

  it("builds the query string safely and skips empty values", async () => {
    const seen: string[] = [];
    const s = setup((url) => { seen.push(url.search); return json(200, {}); });
    await s.client.request({ path: "/shipping/track-shipment", query: { awb: "AB 12&x=1", skip: undefined, none: null, empty: "" } });
    expect(seen[0]).toBe("?awb=AB+12%26x%3D1");
  });

  it("errors never contain the token or the password", async () => {
    const s = setup(() => json(422, { detail: "bad", token: makeJwt(9999999999, 9) }));
    const err: any = await s.client.request({ method: "POST", path: "/orders/create", json: {} }).catch((e) => e);
    const text = `${err.message} ${err.detail}`;
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toMatch(/eyJ[\w-]+\.[\w-]+\.[\w-]+/);
  });

  it("masks phone numbers, emails and tokens in explanations", () => {
    expect(maskPii("call 9876543210 or rahul@example.com")).toBe("call ******3210 or [email]");
    expect(explainBody({ detail: "Invalid phone 9876543210", errors: { weight: "field required" } })).toBe("Invalid phone ******3210 - weight: field required");
    expect(maskPii(`t=${makeJwt(1, 1)}`)).toBe("t=[token]");
  });
});

describe("memory store (same rules as the database one)", () => {
  it("hands out strictly increasing slots", async () => {
    const st = createMemoryStore();
    expect(await st.reserveSlot(600, 1000)).toBe(0);
    expect(await st.reserveSlot(600, 1000)).toBe(600);
    expect(await st.reserveSlot(600, 1000)).toBe(1200);
    expect(await st.reserveSlot(600, 9000)).toBe(0); // the queue has drained
  });

  it("only one holder of the lock; expired locks can be taken", async () => {
    const st = createMemoryStore();
    expect(await st.tryLock("a", 1000, 0)).toBe(true);
    expect(await st.tryLock("b", 1000, 500)).toBe(false);
    expect(await st.tryLock("b", 1000, 1500)).toBe(true);
    await st.unlock("a"); // not the owner: no effect
    expect(await st.tryLock("c", 1000, 1600)).toBe(false);
  });

  it("alert throttle allows one per gap", async () => {
    const st = createMemoryStore();
    expect(await st.throttleAlert("auth", 0, 1000)).toBe(true);
    expect(await st.throttleAlert("auth", 500, 1000)).toBe(false);
    expect(await st.throttleAlert("other", 500, 1000)).toBe(true);
    expect(await st.throttleAlert("auth", 1500, 1000)).toBe(true);
  });
});

beforeEach(() => { vi.restoreAllMocks(); });
