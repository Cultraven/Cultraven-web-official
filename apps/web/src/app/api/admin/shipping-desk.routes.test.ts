// @vitest-environment node
/** The admin routes for returns, failed deliveries and weight disputes: access, confirmations, and how outcomes are reported. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { ShipmaxxError } from "@/lib/shipmaxx/errors";

const h = vi.hoisted(() => ({ admin: true, configured: true, returns: [] as any[], retResult: { result: "ok", message: "done" } as any, ndr: [] as any[], ndrRows: [] as any[], ndrErr: null as any, recorded: [] as any[], accepted: [] as any[], acceptResult: { result: "accepted", message: "Accepted. ₹45 was charged to your ShipMaxx wallet." } as any, disputes: [] as any[], orders: [] as any[] }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: () => h.admin, getAdminUserId: () => "admin1" }));
vi.mock("@/lib/shipmaxx/config", () => ({ isShipmaxxConfigured: () => h.configured }));
vi.mock("@/lib/db", () => ({ connectToDatabase: async () => {} }));
vi.mock("@/lib/models/Order", () => ({ Order: { find: () => ({ select: () => ({ lean: async () => h.orders }) }) } }));
vi.mock("@/lib/shipmaxx/return-flow", () => ({
  approveReturnPickup: async (id: string, a: string) => { h.returns.push(["approve", id, a]); return h.retResult; },
  shipReturnPickup: async (id: string, a: string, i: any) => { h.returns.push(["ship", id, a, i]); return h.retResult; },
  recheckReturn: async (id: string, a: string) => { h.returns.push(["recheck", id, a]); return h.retResult; },
  checkReturnTracking: async (id: string, a: string) => { h.returns.push(["track", id, a]); return h.retResult; },
}));
vi.mock("@/lib/shipmaxx/ndr", async (orig) => ({
  ...(await orig<typeof import("@/lib/shipmaxx/ndr")>()),
  listNdr: async (s?: string) => { if (h.ndrErr) throw h.ndrErr; h.ndr.push(["list", s]); return h.ndrRows; },
  ndrAction: async (id: string, action: string, notes: string) => { if (h.ndrErr) throw h.ndrErr; h.ndr.push(["action", id, action, notes]); return { message: "Action recorded successfully" }; },
  recordOnOrder: async (...a: any[]) => { h.recorded.push(a); },
  listDisputes: async (q: any) => { h.disputes.push(q); return []; },
  disputeHistory: async (id: number) => [{ event: "Dispute Created", description: "", actor: "system", at: null }],
  acceptDispute: async (id: number, seen: number) => { h.accepted.push([id, seen]); return h.acceptResult; },
}));

import { POST as returnPOST } from "./orders/[id]/return/route";
import { GET as ndrGET } from "./ndr/route";
import { POST as ndrPOST } from "./ndr/[ndrId]/action/route";
import { GET as dispGET } from "./weight-disputes/route";
import { GET as histGET } from "./weight-disputes/[id]/route";
import { POST as acceptPOST } from "./weight-disputes/[id]/accept/route";
import { _clearRateLimits } from "@/lib/sanitize";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const req = (url: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => new NextRequest(`http://localhost${url}`, { method, headers: { host: "localhost", "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const XSITE = { origin: "https://evil.com", "sec-fetch-site": "cross-site" };
beforeEach(() => { _clearRateLimits(); h.admin = true; h.configured = true; h.returns = []; h.retResult = { result: "ok", message: "done" }; h.ndr = []; h.ndrRows = []; h.ndrErr = null; h.recorded = []; h.accepted = []; h.acceptResult = { result: "accepted", message: "Accepted. ₹45 was charged to your ShipMaxx wallet." }; h.disputes = []; h.orders = []; });

describe("return route", () => {
  const call = (body: unknown, headers = {}, id = ID) => returnPOST(req(`/api/admin/orders/${id}/return`, "POST", body, headers), { params: Promise.resolve({ id }) });
  it("admin only, same-origin only, real ids only, ShipMaxx set up", async () => {
    h.admin = false; expect((await call({ action: "approve" })).status).toBe(401);
    h.admin = true; expect((await call({ action: "approve" }, XSITE)).status).toBe(403);
    expect((await call({ action: "approve" }, {}, "nope")).status).toBe(404);
    h.configured = false; expect((await call({ action: "approve" })).status).toBe(503);
    expect(h.returns).toHaveLength(0);
  });
  it("each action reaches the right function with the admin's id", async () => {
    await call({ action: "approve" }); await call({ action: "ship", carrierVariantId: 20 }); await call({ action: "recheck" }); await call({ action: "track" });
    expect(h.returns).toEqual([["approve", ID, "admin1"], ["ship", ID, "admin1", { carrierVariantId: 20 }], ["recheck", ID, "admin1"], ["track", ID, "admin1"]]);
  });
  it("junk is refused (ship needs a whole-number carrier id)", async () => {
    for (const body of [{}, { action: "ship" }, { action: "ship", carrierVariantId: "20" }, { action: "ship", carrierVariantId: -1 }, { action: "refund" }]) expect((await call(body)).status).toBe(422);
    expect(h.returns).toHaveLength(0);
  });
  it("outcomes: ok 200, blocked 409, review 202, failed 502", async () => {
    expect((await call({ action: "approve" })).status).toBe(200);
    h.retResult = { result: "blocked", reason: "x" }; expect((await call({ action: "approve" })).status).toBe(409);
    h.retResult = { result: "review", reason: "x" }; const r = await call({ action: "approve" }); expect(r.status).toBe(202); expect((await r.json()).held).toBe(true);
    h.retResult = { result: "failed", reason: "x" }; expect((await call({ action: "approve" })).status).toBe(502);
  });
});

describe("failed deliveries routes", () => {
  const act = (body: unknown, headers = {}, ndrId = "12") => ndrPOST(req(`/api/admin/ndr/${ndrId}/action`, "POST", body, headers), { params: Promise.resolve({ ndrId }) });
  it("the list is admin only and links to our order by shipping number", async () => {
    h.admin = false; expect((await ndrGET(req("/api/admin/ndr"))).status).toBe(401);
    h.admin = true;
    h.ndrRows = [{ id: "12", awb: "AWB1", orderId: 1042, reason: "x", attempt: 1, status: "pending", createdAt: null }];
    h.orders = [{ _id: ID, shipmaxx: { awb: "AWB1" } }];
    const body = await (await ndrGET(req("/api/admin/ndr?status=pending"))).json();
    expect(body.rows[0]).toMatchObject({ ourOrderId: ID, ourOrderNumber: expect.stringMatching(/^CR-/) });
    expect(h.ndr[0]).toEqual(["list", "pending"]);
  });
  it("a ShipMaxx problem reading the list is a plain 502", async () => {
    h.ndrErr = new ShipmaxxError("timeout", "slow");
    expect((await ndrGET(req("/api/admin/ndr"))).status).toBe(502);
  });
  it("actions: admin + same-origin + valid id/action; recorded on our order with the admin's id", async () => {
    h.admin = false; expect((await act({ action: "reattempt" })).status).toBe(401);
    h.admin = true; expect((await act({ action: "reattempt" }, XSITE)).status).toBe(403);
    expect((await act({ action: "reattempt" }, {}, "1;drop")).status).toBe(404);
    expect((await act({ action: "delete" })).status).toBe(422);
    const r = await act({ action: "reattempt", notes: "Customer confirmed tomorrow", awb: "AWB1" });
    expect(r.status).toBe(200);
    expect(h.ndr.at(-1)).toEqual(["action", "12", "reattempt", "Customer confirmed tomorrow"]);
    expect(h.recorded[0][0]).toEqual({ awb: "AWB1" });
    expect(h.recorded[0][1]).toBe("ndr_reattempt");
    expect(h.recorded[0][3]).toBe("admin1");
  });
  it("'return to us' cannot be undone: it is refused without the explicit confirmation", async () => {
    expect((await act({ action: "rto" })).status).toBe(422);
    expect((await act({ action: "rto", confirmRto: false })).status).toBe(422);
    expect(h.ndr.filter((x) => x[0] === "action")).toHaveLength(0);
    expect((await act({ action: "rto", confirmRto: true })).status).toBe(200);
  });
  it("an unclear answer is 'held' (it may have been recorded); a refusal is shown", async () => {
    h.ndrErr = new ShipmaxxError("timeout", "slow", { outcomeUnknown: true });
    const r = await act({ action: "escalate" });
    expect(r.status).toBe(202);
    expect(h.recorded).toHaveLength(0);
    h.ndrErr = new ShipmaxxError("business", "x", { status: 400, detail: "Invalid action" });
    expect((await act({ action: "escalate" })).status).toBe(502);
  });
});

describe("weight dispute routes", () => {
  const accept = (body: unknown, headers = {}, id = "1") => acceptPOST(req(`/api/admin/weight-disputes/${id}/accept`, "POST", body, headers), { params: Promise.resolve({ id }) });
  it("lists and shows history for admins only", async () => {
    h.admin = false;
    expect((await dispGET(req("/api/admin/weight-disputes"))).status).toBe(401);
    expect((await histGET(req("/api/admin/weight-disputes/1"), { params: Promise.resolve({ id: "1" }) })).status).toBe(401);
    h.admin = true;
    expect((await dispGET(req("/api/admin/weight-disputes?status=1&offset=20"))).status).toBe(200);
    expect(h.disputes[0]).toMatchObject({ status: 1, offset: 20, limit: 20 });
    expect((await histGET(req("/api/admin/weight-disputes/1"), { params: Promise.resolve({ id: "1" }) })).status).toBe(200);
    expect((await histGET(req("/api/admin/weight-disputes/x"), { params: Promise.resolve({ id: "x" }) })).status).toBe(404);
  });
  it("accepting needs the typed word AND the amount that was seen", async () => {
    for (const body of [{}, { confirmText: "accept", seenExtraCharge: 45 }, { confirmText: "ACCEPT" }, { confirmText: "ACCEPT", seenExtraCharge: "45" }, { confirmText: "ACCEPT", seenExtraCharge: -1 }]) expect((await accept(body)).status).toBe(422);
    expect(h.accepted).toHaveLength(0);
    expect((await accept({ confirmText: "ACCEPT", seenExtraCharge: 45 })).status).toBe(200);
    expect(h.accepted).toEqual([[1, 45]]);
  });
  it("admin only, same-origin only", async () => {
    h.admin = false; expect((await accept({ confirmText: "ACCEPT", seenExtraCharge: 45 })).status).toBe(401);
    h.admin = true; expect((await accept({ confirmText: "ACCEPT", seenExtraCharge: 45 }, XSITE)).status).toBe(403);
    expect((await accept({ confirmText: "ACCEPT", seenExtraCharge: 45 }, {}, "1/2")).status).toBe(404);
    expect(h.accepted).toHaveLength(0);
  });
  it("blocked 409, review 202, failed 502", async () => {
    h.acceptResult = { result: "blocked", reason: "The extra charge is now ₹450" };
    expect((await accept({ confirmText: "ACCEPT", seenExtraCharge: 45 })).status).toBe(409);
    h.acceptResult = { result: "review", reason: "check" };
    expect((await accept({ confirmText: "ACCEPT", seenExtraCharge: 45 })).status).toBe(202);
    h.acceptResult = { result: "failed", reason: "x" };
    expect((await accept({ confirmText: "ACCEPT", seenExtraCharge: 45 })).status).toBe(502);
  });
  it("is limited to 10 tries a minute", async () => {
    let last = 200;
    for (let i = 0; i < 12; i++) last = (await accept({ confirmText: "ACCEPT", seenExtraCharge: 45 })).status;
    expect(last).toBe(429);
  });
});
