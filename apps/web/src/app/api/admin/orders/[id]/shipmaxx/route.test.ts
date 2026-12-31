// @vitest-environment node
/** Admin ShipMaxx order actions: who may call, what each action needs, and that nothing is created without those. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ admin: true, configured: true, sync: [] as any[], link: [] as any[], syncResult: { result: "created" } as any, linkResult: { ok: true } as any }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: () => h.admin, getAdminUserId: () => "admin1" }));
vi.mock("@/lib/db", () => ({ connectToDatabase: async () => {} }));
vi.mock("@/lib/models/Order", () => ({ Order: { findById: () => ({ select: () => ({ lean: async () => ({ shipmaxx: { state: "created", orderId: 1042 } }) }) }) } }));
vi.mock("@/lib/shipmaxx/config", () => ({ isShipmaxxConfigured: () => h.configured }));
vi.mock("@/lib/shipmaxx/order-sync", () => ({
  syncShipmaxxOrder: async (id: string, opts: any) => { h.sync.push({ id, opts }); return h.syncResult; },
  linkShipmaxxOrder: async (id: string, n: number, _d: any, actor: string) => { h.link.push({ id, n, actor }); return h.linkResult; },
}));
import { POST, GET } from "./route";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const call = (body: unknown, headers: Record<string, string> = {}, id = ID) =>
  POST(new NextRequest(`http://localhost/api/admin/orders/${id}/shipmaxx`, { method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

beforeEach(() => { h.admin = true; h.configured = true; h.sync = []; h.link = []; h.syncResult = { result: "created" }; h.linkResult = { ok: true }; });

describe("POST /api/admin/orders/:id/shipmaxx", () => {
  it("only admins", async () => {
    h.admin = false;
    expect((await call({ action: "send" })).status).toBe(401);
    expect(h.sync).toHaveLength(0);
  });
  it("not from another website", async () => {
    expect((await call({ action: "send" }, { origin: "https://evil.com", "sec-fetch-site": "cross-site" })).status).toBe(403);
  });
  it("send: one attempt from not_sent/failed only, recorded with the admin's id", async () => {
    const r = await call({ action: "send" });
    expect(r.status).toBe(200);
    expect(h.sync[0]).toEqual({ id: ID, opts: { manual: true, from: ["not_sent", "failed"], actorId: "admin1" } });
  });
  it("resend from review needs the 'I checked ShipMaxx' confirmation", async () => {
    expect((await call({ action: "resend" })).status).toBe(422);
    expect((await call({ action: "resend", confirmNotInShipmaxx: false })).status).toBe(422);
    expect(h.sync).toHaveLength(0);
    expect((await call({ action: "resend", confirmNotInShipmaxx: true })).status).toBe(200);
    expect(h.sync[0].opts.from).toEqual(["review"]);
  });
  it("link passes the id and the admin, and a mismatch is a 409 with the reason", async () => {
    expect((await call({ action: "link", shipmaxxOrderId: 1042 })).status).toBe(200);
    expect(h.link[0]).toEqual({ id: ID, n: 1042, actor: "admin1" });
    h.linkResult = { ok: false, error: "That ShipMaxx order does not match ours: total is ₹5" };
    const r = await call({ action: "link", shipmaxxOrderId: 1042 });
    expect(r.status).toBe(409);
    expect((await r.json()).error).toContain("does not match");
  });
  it("junk is refused", async () => {
    for (const body of [{}, { action: "delete" }, { action: "link" }, { action: "link", shipmaxxOrderId: "12" }, { action: "link", shipmaxxOrderId: -3 }, { action: "link", shipmaxxOrderId: 1.5 }]) expect((await call(body)).status).toBe(422);
    expect((await call({ action: "send" }, {}, "not-an-id")).status).toBe(404);
  });
  it("says so when ShipMaxx is not set up", async () => {
    h.configured = false;
    expect((await call({ action: "send" })).status).toBe(503);
  });
  it("a skipped send is shown to the admin as a conflict, with the reason", async () => {
    h.syncResult = { result: "skipped", reason: "not confirmed yet, already sent, or already being sent" };
    const r = await call({ action: "send" });
    expect(r.status).toBe(409);
    expect((await r.json()).error).toContain("already");
  });
  it("review and failed results are explained", async () => {
    h.syncResult = { result: "review", reason: "total is ₹5" };
    expect((await (await call({ action: "send" })).json()).message).toContain("Held for review");
  });
  it("GET is not allowed", async () => expect((await GET()).status).toBe(405));
});
