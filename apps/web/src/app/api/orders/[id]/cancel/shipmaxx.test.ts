// @vitest-environment node
/** Customer cancel, with and without a ShipMaxx shipping number: with one, it is a request for the admin, never instant. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({ cur: {} as any, updates: [] as any[], released: 0 }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => undefined }));
vi.mock("@/lib/db", () => ({ connectToDatabase: async () => {} }));
vi.mock("@/lib/customer-auth", () => ({ currentCustomer: async () => ({ userId: "u1", email: "a@b.co" }) }));
vi.mock("@/lib/order-notify", () => ({ notifyStatusChange: async () => {}, notifyAdminCustomerAction: async () => {} }));
vi.mock("@/lib/inventory", () => ({ releaseOrderStock: async () => { h.released++; } }));
vi.mock("@/lib/models/Order", () => ({
  Order: {
    findOne: () => ({ lean: async () => h.cur }),
    findOneAndUpdate: (filter: any, update: any) => ({ lean: async () => { h.updates.push({ filter, update }); return { ...h.cur, ...(update.$set ?? {}) }; } }),
  },
}));
import { POST } from "./route";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const base = () => ({ _id: ID, userId: "u1", fulfillmentStatus: "packed", createdAt: new Date(), cancelRequestedAt: null, paymentStatus: "paid" });
const cancel = () => POST(new NextRequest(`http://localhost/api/orders/${ID}/cancel`, { method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ reason: "Ordered by mistake", note: "I ordered the wrong size." }) }), { params: Promise.resolve({ id: ID }) });

beforeEach(() => { h.cur = base(); h.updates = []; h.released = 0; });

describe("customer cancel and the shipping number", () => {
  it("no shipping number: still cancelled instantly, stock released", async () => {
    const r = await cancel();
    expect(r.status).toBe(200);
    expect(h.updates[0].update.$set.fulfillmentStatus).toBe("cancelled");
  });
  it("a shipping number exists: only a REQUEST is recorded; the order stays as it is", async () => {
    h.cur.shipmaxx = { state: "created", orderId: 1042, awb: "AWB123456", awbState: "created" };
    const r = await cancel();
    expect(r.status).toBe(200);
    expect((await r.json()).requested).toBe(true);
    const u = h.updates[0];
    expect(u.update.$set.cancelRequestedAt).toBeInstanceOf(Date);
    expect(u.update.$set.fulfillmentStatus).toBeUndefined();
    expect(u.filter.fulfillmentStatus.$in).toContain("packed");
  });
  it("a number being created counts too", async () => {
    h.cur.shipmaxx = { state: "created", orderId: 1042, awbState: "creating" };
    expect((await (await cancel()).json()).requested).toBe(true);
  });
  it("asking twice is refused", async () => {
    h.cur.shipmaxx = { state: "created", orderId: 1042, awb: "AWB123456", awbState: "created" };
    h.cur.cancelRequestedAt = new Date();
    expect((await cancel()).status).toBe(409);
    expect(h.updates).toHaveLength(0);
  });
});
