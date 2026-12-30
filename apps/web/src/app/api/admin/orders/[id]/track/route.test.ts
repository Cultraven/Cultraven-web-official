// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ admin: true, configured: true, calls: [] as string[], result: { result: "updated", status: "Out for Delivery", moved: "out_for_delivery" } as any }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: () => h.admin, getAdminUserId: () => "admin1" }));
vi.mock("@/lib/shipmaxx/config", () => ({ isShipmaxxConfigured: () => h.configured }));
vi.mock("@/lib/shipmaxx/tracking", () => ({ trackOne: async (id: string) => { h.calls.push(id); return h.result; } }));
import { POST, GET } from "./route";
import { _clearRateLimits } from "@/lib/sanitize";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const call = (headers: Record<string, string> = {}, id = ID) => POST(new NextRequest(`http://localhost/api/admin/orders/${id}/track`, { method: "POST", headers: { host: "localhost", ...headers } }), { params: Promise.resolve({ id }) });
beforeEach(() => { _clearRateLimits(); h.admin = true; h.configured = true; h.calls = []; h.result = { result: "updated", status: "Out for Delivery", moved: "out_for_delivery" }; });

describe("POST /api/admin/orders/:id/track", () => {
  it("admin only, same-origin only, real order ids only", async () => {
    h.admin = false;
    expect((await call()).status).toBe(401);
    h.admin = true;
    expect((await call({ origin: "https://evil.com", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await call({}, "nope")).status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });
  it("reports what the courier said and whether the order moved", async () => {
    const r = await call();
    expect(r.status).toBe(200);
    expect((await r.json()).message).toContain('moved to "out for delivery"');
    h.result = { result: "unchanged", status: "In-Transit" };
    expect((await (await call()).json()).message).toContain("did not change");
  });
  it("nothing to check = 409; ShipMaxx trouble = 502; not set up = 503; GET = 405", async () => {
    h.result = { result: "skipped", reason: "no active shipping number" };
    expect((await call()).status).toBe(409);
    h.result = { result: "error", reason: "timeout" };
    expect((await call()).status).toBe(502);
    h.configured = false;
    expect((await call()).status).toBe(503);
    expect((await GET()).status).toBe(405);
  });
  it("is rate limited", async () => {
    let last = 200;
    for (let i = 0; i < 32; i++) last = (await call()).status;
    expect(last).toBe(429);
  });
});
