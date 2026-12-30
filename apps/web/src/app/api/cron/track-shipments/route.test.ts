// @vitest-environment node
/** The scheduled tracking job: closed without the secret, runs with it, never reveals customer data. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ configured: true, runs: 0, result: { checked: 3, updated: 1, unchanged: 2, errors: 0 } as any, crash: false }));
vi.mock("@/lib/shipmaxx/config", () => ({ isShipmaxxConfigured: () => h.configured }));
vi.mock("@/lib/shipmaxx/tracking", () => ({ runTrackingBatch: async () => { h.runs++; if (h.crash) throw new Error("boom 9826741358"); return h.result; } }));
import { GET, POST } from "./route";

const SECRET = "a-very-long-random-secret-value-1234567890";
const call = (fn: typeof GET, auth?: string) => fn(new NextRequest("http://localhost/api/cron/track-shipments", { headers: auth ? { authorization: auth } : {} }));
let saved: string | undefined;
beforeEach(() => { saved = process.env.CRON_SECRET; process.env.CRON_SECRET = SECRET; h.configured = true; h.runs = 0; h.crash = false; });
afterEach(() => { if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved; });

describe("/api/cron/track-shipments", () => {
  it("runs with the right secret (GET like Vercel Cron, POST like a script)", async () => {
    for (const fn of [GET, POST]) {
      const r = await call(fn, `Bearer ${SECRET}`);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true, checked: 3, updated: 1, unchanged: 2, errors: 0 });
    }
    expect(h.runs).toBe(2);
  });
  it("nothing runs without it, or with a wrong one", async () => {
    for (const auth of [undefined, "", "Bearer", "Bearer wrong", `Basic ${SECRET}`, `bearer ${SECRET}`, `Bearer ${SECRET}x`, `Bearer ${SECRET.slice(1)}`]) expect((await call(GET, auth)).status).toBe(401);
    expect(h.runs).toBe(0);
  });
  it("is OFF when no (or a short) secret is set: even the 'right' empty header does not open it", async () => {
    process.env.CRON_SECRET = "";
    expect((await call(GET, "Bearer ")).status).toBe(503);
    process.env.CRON_SECRET = "short";
    expect((await call(GET, "Bearer short")).status).toBe(503);
    delete process.env.CRON_SECRET;
    expect((await call(GET, "Bearer x")).status).toBe(503);
    expect(h.runs).toBe(0);
  });
  it("does nothing, politely, while ShipMaxx is not set up", async () => {
    h.configured = false;
    const r = await call(GET, `Bearer ${SECRET}`);
    expect(r.status).toBe(200);
    expect((await r.json()).skipped).toBeTruthy();
    expect(h.runs).toBe(0);
  });
  it("a crash is a plain 500 without details", async () => {
    h.crash = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await call(GET, `Bearer ${SECRET}`);
    expect(r.status).toBe(500);
    expect(JSON.stringify(await r.json())).not.toContain("9826741358");
    spy.mockRestore();
  });
});
