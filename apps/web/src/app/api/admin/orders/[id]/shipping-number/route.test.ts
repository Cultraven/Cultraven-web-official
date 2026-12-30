// @vitest-environment node
/** Cancel / check a shipping number: admin only, validated input, outcomes reported, customer emailed and stock released only on a real order cancel. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ admin: true, configured: true, cancels: [] as any[], resolves: [] as any[], cancelResult: { result: "cancelled", orderCancelled: true, refundPending: true } as any, resolveResult: { ok: true, message: "ok" } as any, emails: [] as any[], released: [] as string[] }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => { void fn(); } }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: () => h.admin, getAdminUserId: () => "admin1" }));
vi.mock("@/lib/shipmaxx/config", () => ({ isShipmaxxConfigured: () => h.configured }));
vi.mock("@/lib/inventory", () => ({ releaseOrderStock: async (id: string) => { h.released.push(id); } }));
vi.mock("@/lib/order-notify", () => ({ notifyStatusChange: async (id: string, info: any) => { h.emails.push({ id, info }); } }));
vi.mock("@/lib/shipmaxx/cancel", () => ({ cancelShippingNumber: async (id: string, admin: string, o: any) => { h.cancels.push({ id, admin, o }); return h.cancelResult; } }));
vi.mock("@/lib/shipmaxx/awb-review", () => ({ resolveAwbReview: async (id: string, admin: string, input: any) => { h.resolves.push({ id, admin, input }); return h.resolveResult; } }));
import { POST, GET } from "./route";
import { _clearRateLimits } from "@/lib/sanitize";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const call = (body: unknown, headers: Record<string, string> = {}, id = ID) =>
  POST(new NextRequest(`http://localhost/api/admin/orders/${id}/shipping-number`, { method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
beforeEach(() => { _clearRateLimits(); h.admin = true; h.configured = true; h.cancels = []; h.resolves = []; h.emails = []; h.released = []; h.cancelResult = { result: "cancelled", orderCancelled: true, refundPending: true }; h.resolveResult = { ok: true, message: "ok" }; });

describe("cancel", () => {
  it("admin only, same-origin only", async () => {
    h.admin = false;
    expect((await call({ action: "cancel", reason: "Customer asked" })).status).toBe(401);
    h.admin = true;
    expect((await call({ action: "cancel", reason: "Customer asked" }, { origin: "https://evil.com", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect(h.cancels).toHaveLength(0);
  });
  it("needs a reason", async () => {
    for (const body of [{ action: "cancel" }, { action: "cancel", reason: "" }, { action: "cancel", reason: "ab" }, { action: "cancel", reason: "x".repeat(201) }]) expect((await call(body)).status).toBe(422);
    expect(h.cancels).toHaveLength(0);
  });
  it("cancelling the number AND the order: stock goes back and the customer is told, once", async () => {
    const r = await call({ action: "cancel", reason: "Customer asked", alsoCancelOrder: true });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ ok: true, orderCancelled: true, refundPending: true });
    expect(body.message).toContain("refund is now pending");
    expect(h.cancels[0]).toEqual({ id: ID, admin: "admin1", o: { reason: "Customer asked", alsoCancelOrder: true } });
    expect(h.released).toEqual([ID]);
    expect(h.emails).toEqual([{ id: ID, info: { status: "cancelled", note: "Customer asked" } }]);
  });
  it("cancelling only the number: no email, no restock, order unchanged", async () => {
    h.cancelResult = { result: "cancelled", orderCancelled: false, refundPending: false };
    const r = await call({ action: "cancel", reason: "Wrong courier" });
    expect((await r.json()).message).toContain("The order itself is unchanged");
    expect(h.released).toHaveLength(0);
    expect(h.emails).toHaveLength(0);
  });
  it("failed / blocked / review: reported, and NO email or restock", async () => {
    h.cancelResult = { result: "failed", reason: "ShipMaxx could not cancel it: in transit" };
    expect((await call({ action: "cancel", reason: "Customer asked", alsoCancelOrder: true })).status).toBe(502);
    h.cancelResult = { result: "blocked", reason: "nope" };
    expect((await call({ action: "cancel", reason: "Customer asked" })).status).toBe(409);
    h.cancelResult = { result: "review", reason: "check" };
    const r = await call({ action: "cancel", reason: "Customer asked" });
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ held: true });
    expect(h.released).toHaveLength(0);
    expect(h.emails).toHaveLength(0);
  });
});

describe("resolve", () => {
  it.each([
    [{ action: "resolve", outcome: "none" }, { outcome: "none" }],
    [{ action: "resolve", outcome: "found", awb: "REAL999999" }, { outcome: "found", awb: "REAL999999" }],
    [{ action: "resolve", outcome: "active" }, { outcome: "active" }],
    [{ action: "resolve", outcome: "cancelled" }, { outcome: "cancelled", alsoCancelOrder: false, reason: undefined }],
  ])("%j", async (body, expected) => {
    expect((await call(body)).status).toBe(200);
    expect(h.resolves[0]).toEqual({ id: ID, admin: "admin1", input: expected });
  });
  it("junk is refused", async () => {
    for (const body of [{ action: "resolve" }, { action: "resolve", outcome: "found" }, { action: "resolve", outcome: "found", awb: "../x" }, { action: "resolve", outcome: "maybe" }, { action: "delete" }]) expect((await call(body)).status).toBe(422);
    expect(h.resolves).toHaveLength(0);
  });
  it("a refusal from the check is shown; cancelling the order through it releases stock and emails", async () => {
    h.resolveResult = { ok: false, error: "ShipMaxx shows REAL999999 on this order" };
    expect((await call({ action: "resolve", outcome: "none" })).status).toBe(409);
    h.resolveResult = { ok: true, message: "Recorded as cancelled.", orderCancelled: true };
    await call({ action: "resolve", outcome: "cancelled", alsoCancelOrder: true, reason: "Customer asked" });
    expect(h.released).toEqual([ID]);
    expect(h.emails).toHaveLength(1);
  });
});

it("not set up = 503, GET = 405", async () => {
  h.configured = false;
  expect((await call({ action: "cancel", reason: "Customer asked" })).status).toBe(503);
  expect((await GET()).status).toBe(405);
});
