// @vitest-environment node
/** The admin "Approve and ship" route: who can call it, the required confirmation, how each outcome is reported, the customer email. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ admin: true, configured: true, calls: [] as any[], result: { result: "created", awb: "AWB123456", courier: "Delhivery", moved: true } as any, emails: [] as any[] }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => { void fn(); } }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: () => h.admin, getAdminUserId: () => "admin1" }));
vi.mock("@/lib/shipmaxx/config", () => ({ isShipmaxxConfigured: () => h.configured }));
vi.mock("@/lib/order-notify", () => ({ notifyStatusChange: async (id: string, info: any) => { h.emails.push({ id, info }); } }));
vi.mock("@/lib/shipmaxx/ship", () => ({ approveAndShip: async (id: string, admin: string) => { h.calls.push({ id, admin }); return h.result; } }));
import { POST, GET } from "./route";
import { _clearRateLimits } from "@/lib/sanitize";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const call = (body: unknown, headers: Record<string, string> = {}, id = ID) =>
  POST(new NextRequest(`http://localhost/api/admin/orders/${id}/ship`, { method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => { _clearRateLimits(); h.admin = true; h.configured = true; h.calls = []; h.emails = []; h.result = { result: "created", awb: "AWB123456", courier: "Delhivery", moved: true }; });

describe("POST /api/admin/orders/:id/ship", () => {
  it("customers and signed-out visitors cannot spend wallet money", async () => {
    h.admin = false;
    expect((await call({ confirm: true })).status).toBe(401);
    expect(h.calls).toHaveLength(0);
  });
  it("another website cannot trigger it", async () => {
    expect((await call({ confirm: true }, { origin: "https://evil.com", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });
  it("needs the explicit approval in the request", async () => {
    for (const body of [{}, { confirm: false }, { confirm: "yes" }, { approve: true }]) expect((await call(body)).status).toBe(422);
    expect(h.calls).toHaveLength(0);
  });
  it("a bad order id is a 404; ShipMaxx not set up is a 503", async () => {
    expect((await call({ confirm: true }, {}, "nope")).status).toBe(404);
    h.configured = false;
    expect((await call({ confirm: true })).status).toBe(503);
    expect(h.calls).toHaveLength(0);
  });
  it("success: reports the number, records the admin, and emails the customer once", async () => {
    const r = await call({ confirm: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, awb: "AWB123456", courier: "Delhivery" });
    expect(h.calls[0]).toEqual({ id: ID, admin: "admin1" });
    expect(h.emails).toEqual([{ id: ID, info: { status: "packed", courier: "Delhivery", trackingNumber: "AWB123456" } }]);
  });
  it("no customer email when the status did not move (already packed)", async () => {
    h.result = { result: "created", awb: "AWB1234", courier: "", moved: false };
    await call({ confirm: true });
    expect(h.emails).toHaveLength(0);
  });
  it("blocked = 409 with the reason; review = 202 held; failed = 502", async () => {
    h.result = { result: "blocked", reason: "This order is not paid yet." };
    const b = await call({ confirm: true });
    expect(b.status).toBe(409);
    expect((await b.json()).error).toContain("not paid");
    h.result = { result: "review", reason: "Check ShipMaxx" };
    const rv = await call({ confirm: true });
    expect(rv.status).toBe(202);
    expect(await rv.json()).toMatchObject({ ok: false, held: true });
    h.result = { result: "failed", reason: "The ShipMaxx wallet is too low." };
    expect((await call({ confirm: true })).status).toBe(502);
    expect(h.emails).toHaveLength(0);
  });
  it("limits how fast one admin can try", async () => {
    let last = 200;
    for (let i = 0; i < 22; i++) last = (await call({ confirm: true })).status;
    expect(last).toBe(429);
  });
  it("GET is not allowed", async () => expect((await GET()).status).toBe(405));
});
