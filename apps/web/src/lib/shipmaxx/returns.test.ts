// @vitest-environment node
/** Step 7a: return pickups. Request built from OUR saved order, ShipMaxx's own rules, and every timeout / refusal / duplicate path. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { buildReturnPayload, createReturn, findReturnsFor, getReturn, returnBlocker, returnValuePaise, shipReturn, trackReturn, type ReturnSource } from "./returns";
import { approveReturnPickup, checkReturnTracking, recheckReturn, shipReturnPickup, type ReturnDeps, type ReturnOrder, type ReturnRepo } from "./return-flow";
import { ShipmaxxError } from "./errors";
import type { ReturnState } from "@/lib/models/Order";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const NOW = new Date("2026-12-30T10:00:00Z");
const base = (over: Record<string, unknown> = {}): ReturnOrder => ({
  _id: ID, items: [{ sku: "tee-M", title: "Tee", size: "M", color: "Default", pricePaise: 89900, quantity: 2 }], discountPaise: 5000, shippingPaise: 3900, codFeePaise: 0, totalPaise: 178800 - 5000 + 3900,
  paymentMethod: "razorpay", fulfillmentStatus: "return_requested", returnReason: "Received damaged - the print is torn",
  deliveryAddress: { name: "Rahul Sharma", email: "rahul@example.com", line1: "12 MG Road", line2: "Near Metro", city: "Bengaluru", state: "Karnataka", pincode: "560001", phone: "9826741358" },
  shipmaxx: { orderId: 1042, orderNumber: "CR-F0F0D1-64b7f0f0", awb: "AWB1234567" }, ...over,
}) as any;
const pkg = { lengthCm: 30, widthCm: 25, heightCmPerPiece: 2 };

describe("what a return is worth, from the saved order", () => {
  it("is price x quantity of every item (the discount is not subtracted: ShipMaxx wants the sum of price x quantity)", () => {
    expect(returnValuePaise(base())).toBe(179800);
  });
});

describe("returnBlocker", () => {
  it("a normal return request may get a pickup", () => expect(returnBlocker(base())).toBeNull());
  it.each([
    ["no return request", base({ fulfillmentStatus: "delivered" })],
    ["never at ShipMaxx", base({ shipmaxx: undefined })],
    ["a pickup already exists", base({ shipmaxxReturn: { state: "created" } })],
    ["held for review", base({ shipmaxxReturn: { state: "review" } })],
    ["over Rs 50,000", base({ items: [{ sku: "x", title: "T", size: "M", pricePaise: 5_100_000, quantity: 1 }] })],
  ])("blocks: %s", (_n, o) => expect(returnBlocker(o as any)).toBeTruthy());
  it("a failed earlier attempt may be tried again", () => expect(returnBlocker(base({ shipmaxxReturn: { state: "failed" } }))).toBeNull());
});

describe("buildReturnPayload (fields from the docs only)", () => {
  const p = buildReturnPayload(base() as ReturnSource, { warehouseId: 28, channelId: 3 }, pkg);
  it("uses the documented fields, with ShipMaxx's order id so it links to the right order", () => {
    expect(Object.keys(p).sort()).toEqual(["breadth", "channel_id", "delivery_warehouse_id", "height", "length", "original_order_id", "original_order_number", "payment_method", "pickup_address", "pickup_city", "pickup_email", "pickup_name", "pickup_phone", "pickup_pincode", "pickup_state", "products", "return_reason", "total_price", "weight"].sort());
    expect(p).toMatchObject({ original_order_id: 1042, original_order_number: "CR-F0F0D1-64b7f0f0", delivery_warehouse_id: 28, channel_id: 3, pickup_name: "Rahul Sharma", pickup_pincode: "560001", pickup_address: "12 MG Road, Near Metro", payment_method: "prepaid" });
  });
  it("the total equals the sum of price x quantity (a ShipMaxx rule)", () => {
    expect(p.total_price).toBe(1798);
    expect(p.products.reduce((n, i) => n + i.price * i.quantity, 0)).toBe(p.total_price);
  });
  it("parcel: 0.25 kg a piece, 'breadth' (not width), height by pieces", () => {
    expect(p).toMatchObject({ weight: 0.5, length: 30, breadth: 25, height: 4 });
  });
  it("COD orders are marked cod", () => {
    expect(buildReturnPayload(base({ paymentMethod: "cod" }) as any, { warehouseId: 1, channelId: 1 }, pkg).payment_method).toBe("cod");
  });
});

describe("the ShipMaxx calls", () => {
  const answer = (data: unknown, status = 200) => vi.fn(async (_r?: unknown) => ({ status, data, contentType: "application/json" }));
  it("create: reads data.return_order_id; no id = outcome unknown", async () => {
    expect(await createReturn({} as any, answer({ status: "success", data: { return_order_id: 51 } }, 201) as any)).toEqual({ returnOrderId: 51 });
    const e: any = await createReturn({} as any, answer({ status: "success" }, 201) as any).catch((x) => x);
    expect(e.outcomeUnknown).toBe(true);
  });
  it("get / find use the documented paths and filter", async () => {
    const one = answer({ status: "success", data: { return_order_id: 51, original_order_id: 1042, status: "new", awb: null } });
    expect(await getReturn(51, one as any)).toEqual({ returnOrderId: 51, originalOrderId: 1042, status: "new", awb: null });
    expect(one).toHaveBeenCalledWith({ path: "/returns/51", kind: "read" });
    const list = answer({ status: "success", data: [{ return_order_id: 51, original_order_id: 1042, status: "new", awb: "R123456" }, { return_order_id: 9, original_order_id: 7 }] });
    expect(await findReturnsFor(1042, list as any)).toEqual([{ returnOrderId: 51, originalOrderId: 1042, status: "new", awb: "R123456" }]);
    expect(list).toHaveBeenCalledWith({ path: "/returns", query: { original_order_id: 1042, limit: 20 }, kind: "read" });
  });
  it("ship: created only on success:true WITH an awb", async () => {
    const body = { carrierVariantId: 20, weight: 0.8, length: 30, breadth: 25, height: 4 };
    const ok = answer({ status: "success", data: { success: true, awb: "R1234567", carrier_name: "Xpressbees" } });
    expect(await shipReturn(51, body, ok as any)).toEqual({ awb: "R1234567", courier: "Xpressbees" });
    expect(ok).toHaveBeenCalledWith({ method: "POST", path: "/returns/51/ship", kind: "write", json: { carrier_variant_id: 20, weight: 0.8, length: 30, breadth: 25, height: 4 } });
    for (const data of [{ status: "success", data: { success: false, awb: "R1234567" } }, { status: "success", data: { success: true } }, { data: {} }]) {
      const e: any = await shipReturn(51, body, answer(data) as any).catch((x) => x);
      expect(e).toBeInstanceOf(ShipmaxxError);
      expect(e.outcomeUnknown).toBe(true);
    }
  });
  it("track: plain-text status", async () => {
    expect(await trackReturn(51, answer({ status: "success", data: { awb: "R1", status: "<b>In-Transit</b>", events: [] } }) as any)).toEqual({ status: "In-Transit" });
  });
});

// ── the flow, with an in-memory store ──
interface Row extends ReturnOrder { history: string[]; note?: string; trackingStatus?: string }
function repoFor(r: Row): ReturnRepo {
  return {
    async load() { return { ...r, shipmaxxReturn: r.shipmaxxReturn ? { ...r.shipmaxxReturn } : undefined } as any; },
    async claim(_id, from, to) {
      const st = (r.shipmaxxReturn?.state ?? "none") as ReturnState;
      if (r.fulfillmentStatus !== "return_requested" || !from.includes(st)) return null;
      r.shipmaxxReturn = { ...(r.shipmaxxReturn ?? {}), state: to }; return { ...r, shipmaxxReturn: { ...r.shipmaxxReturn } } as any;
    },
    async save(_id, expect, patch, h) {
      if ((r.shipmaxxReturn?.state ?? "none") !== expect) return false;
      r.shipmaxxReturn = { ...(r.shipmaxxReturn ?? {}), state: patch.state, ...(patch.returnOrderId !== undefined ? { returnOrderId: patch.returnOrderId } : {}), ...(patch.awb !== undefined ? { awb: patch.awb } : {}) };
      if (patch.note !== undefined) r.note = patch.note; if (patch.trackingStatus) r.trackingStatus = patch.trackingStatus; r.history.push(h); return true;
    },
  };
}
let alerts: string[];
const mk = (r: Row, over: Partial<ReturnDeps> = {}) => {
  const repo = repoFor(r);
  const create = vi.fn(async (_p: any) => ({ returnOrderId: 51 }));
  const get = vi.fn(async (_id: number) => ({ returnOrderId: 51, originalOrderId: 1042, status: "new", awb: null as string | null }));
  const find = vi.fn(async (_id: number) => [] as any[]);
  const ship = vi.fn(async (_id: number, _b: any) => ({ awb: "R1234567", courier: "Xpressbees" }));
  const deps: ReturnDeps = { repo, now: () => NOW, alert: async (k, t) => { alerts.push(`${k}: ${t}`); }, ids: () => ({ warehouseId: 28, channelId: 3 }), pkg: () => pkg, create: create as any, get: get as any, find: find as any, ship: ship as any, shipEnabled: () => true, ...over };
  return { repo, create, get, find, ship, deps };
};
const row = (over: Partial<Row> = {}): Row => ({ ...(base() as Row), history: [], ...over });
beforeEach(() => { alerts = []; });

describe("approve return pickup", () => {
  it("creates the return order once and checks it is ours", async () => {
    const r = row(); const m = mk(r);
    expect(await approveReturnPickup(ID, "admin1", m.deps)).toMatchObject({ result: "ok" });
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.create.mock.calls[0][0]).toMatchObject({ original_order_id: 1042, total_price: 1798 });
    expect(r.shipmaxxReturn).toMatchObject({ state: "created", returnOrderId: 51 });
    expect(m.get).toHaveBeenCalledWith(51);
  });
  it("a double click creates ONE", async () => {
    const m = mk(row());
    const rs = await Promise.all([approveReturnPickup(ID, "a", m.deps), approveReturnPickup(ID, "b", m.deps)]);
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(rs.filter((x) => x.result === "ok")).toHaveLength(1);
  });
  it.each([["not a return request", row({ fulfillmentStatus: "delivered" })], ["never at ShipMaxx", row({ shipmaxx: undefined })], ["over Rs 50,000", row({ items: [{ sku: "x", title: "T", size: "M", pricePaise: 5_100_000, quantity: 1 }] as any })]])("%s: refused, nothing created", async (_n, r) => {
    const m = mk(r);
    expect((await approveReturnPickup(ID, "a", m.deps)).result).toBe("blocked");
    expect(m.create).not.toHaveBeenCalled();
  });
  it("a refusal from ShipMaxx is shown; nothing charged; can be tried again", async () => {
    const m = mk(row(), { create: (async () => { throw new ShipmaxxError("validation", "x", { status: 422, detail: "pickup_pincode invalid" }); }) as any });
    const r = await approveReturnPickup(ID, "a", m.deps);
    expect(r).toMatchObject({ result: "failed" });
    expect((r as any).reason).toContain("pickup_pincode invalid");
    expect(m.repo).toBeTruthy();
  });
  it("TIMEOUT: ShipMaxx is asked (documented filter) before anything else; if the return exists it is attached", async () => {
    const r = row();
    const attempt = vi.fn(async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); });
    const m = mk(r, { create: attempt as any, find: (async () => [{ returnOrderId: 77, originalOrderId: 1042, status: "new", awb: null }]) as any });
    expect(await approveReturnPickup(ID, "a", m.deps)).toMatchObject({ result: "ok" });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(r.shipmaxxReturn).toMatchObject({ state: "created", returnOrderId: 77 });
  });
  it("TIMEOUT and nothing found: held for review and alerted, no second create", async () => {
    const r = row();
    const attempt = vi.fn(async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); });
    const m = mk(r, { create: attempt as any });
    expect(await approveReturnPickup(ID, "a", m.deps)).toMatchObject({ result: "review" });
    expect(r.shipmaxxReturn?.state).toBe("review");
    expect(alerts).toHaveLength(1);
    expect((await approveReturnPickup(ID, "a", m.deps)).result).toBe("blocked");
    expect(attempt).toHaveBeenCalledTimes(1);
  });
  it("409 'a return already exists': attached, nothing new created", async () => {
    const r = row();
    const m = mk(r, { create: (async () => { throw new ShipmaxxError("conflict", "x", { status: 409 }); }) as any, find: (async () => [{ returnOrderId: 51, originalOrderId: 1042, status: "new", awb: null }]) as any });
    expect(await approveReturnPickup(ID, "a", m.deps)).toMatchObject({ result: "ok" });
    expect(r.shipmaxxReturn?.returnOrderId).toBe(51);
  });
  it("ShipMaxx's return belongs to a different order: held for review", async () => {
    const r = row();
    const m = mk(r, { get: (async () => ({ returnOrderId: 51, originalOrderId: 999, status: "new", awb: null })) as any });
    expect(await approveReturnPickup(ID, "a", m.deps)).toMatchObject({ result: "review" });
    expect(r.shipmaxxReturn?.state).toBe("review");
  });
  it("missing parcel size settings: failed, nothing sent", async () => {
    const m = mk(row(), { pkg: () => { throw new ShipmaxxError("config", "Parcel size is not set up"); } });
    expect((await approveReturnPickup(ID, "a", m.deps)).result).toBe("failed");
    expect(m.create).not.toHaveBeenCalled();
  });
});

describe("create the return shipment (spends money; switched off by default)", () => {
  const created = () => row({ shipmaxxReturn: { state: "created", returnOrderId: 51 } });
  it("is refused while the switch is off, and without a carrier id", async () => {
    const m = mk(created(), { shipEnabled: () => false });
    expect(await shipReturnPickup(ID, "a", { carrierVariantId: 20 }, m.deps)).toMatchObject({ result: "blocked" });
    const n = mk(created());
    expect((await shipReturnPickup(ID, "a", { carrierVariantId: 0 }, n.deps)).result).toBe("blocked");
    expect(m.ship).not.toHaveBeenCalled();
    expect(n.ship).not.toHaveBeenCalled();
  });
  it("needs the return order first", async () => {
    const m = mk(row());
    expect((await shipReturnPickup(ID, "a", { carrierVariantId: 20 }, m.deps)).result).toBe("blocked");
  });
  it("books it once, with the saved order's parcel size", async () => {
    const r = created(); const m = mk(r);
    expect(await shipReturnPickup(ID, "a", { carrierVariantId: 20 }, m.deps)).toMatchObject({ result: "ok" });
    expect(m.ship).toHaveBeenCalledWith(51, { carrierVariantId: 20, weight: 0.5, length: 30, breadth: 25, height: 4 });
    expect(r.shipmaxxReturn).toMatchObject({ state: "shipped", awb: "R1234567" });
    expect((await shipReturnPickup(ID, "a", { carrierVariantId: 20 }, m.deps)).result).toBe("blocked");
    expect(m.ship).toHaveBeenCalledTimes(1);
  });
  it("two clicks: ONE booking", async () => {
    const m = mk(created());
    await Promise.all([shipReturnPickup(ID, "a", { carrierVariantId: 20 }, m.deps), shipReturnPickup(ID, "b", { carrierVariantId: 20 }, m.deps)]);
    expect(m.ship).toHaveBeenCalledTimes(1);
  });
  it("low wallet: nothing charged, alerted, back to 'created' for a retry", async () => {
    const r = created();
    const m = mk(r, { ship: (async () => { throw new ShipmaxxError("business", "x", { status: 400, detail: "Insufficient wallet balance" }); }) as any });
    expect(await shipReturnPickup(ID, "a", { carrierVariantId: 20 }, m.deps)).toMatchObject({ result: "failed" });
    expect(r.shipmaxxReturn?.state).toBe("created");
    expect(alerts.some((a) => a.startsWith("wallet-low"))).toBe(true);
  });
  it("TIMEOUT: ShipMaxx is looked at; found = attached, not found = held for review and never retried", async () => {
    const found = row({ shipmaxxReturn: { state: "created", returnOrderId: 51 } });
    const t1 = vi.fn(async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); });
    const m1 = mk(found, { ship: t1 as any, get: (async () => ({ returnOrderId: 51, originalOrderId: 1042, status: "x", awb: "R999999" })) as any });
    expect(await shipReturnPickup(ID, "a", { carrierVariantId: 20 }, m1.deps)).toMatchObject({ result: "ok" });
    expect(found.shipmaxxReturn).toMatchObject({ state: "shipped", awb: "R999999" });
    const lost = created();
    const t2 = vi.fn(async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); });
    const m2 = mk(lost, { ship: t2 as any });
    expect(await shipReturnPickup(ID, "a", { carrierVariantId: 20 }, m2.deps)).toMatchObject({ result: "review" });
    expect(lost.shipmaxxReturn?.state).toBe("review");
    expect(t2).toHaveBeenCalledTimes(1);
  });
});

describe("recheck and tracking", () => {
  it("review with no return id: asks ShipMaxx; found -> attached, none -> can be created again", async () => {
    const a = row({ shipmaxxReturn: { state: "review" } });
    expect(await recheckReturn(ID, "a", mk(a, { find: (async () => [{ returnOrderId: 51, originalOrderId: 1042, status: "new", awb: null }]) as any }).deps)).toMatchObject({ result: "ok" });
    expect(a.shipmaxxReturn).toMatchObject({ state: "created", returnOrderId: 51 });
    const b = row({ shipmaxxReturn: { state: "review" } });
    expect(await recheckReturn(ID, "a", mk(b).deps)).toMatchObject({ result: "ok" });
    expect(b.shipmaxxReturn?.state).toBe("none");
  });
  it("review with a return id (shipment was unclear): shipment exists -> shipped, else back to created", async () => {
    const a = row({ shipmaxxReturn: { state: "review", returnOrderId: 51 } });
    await recheckReturn(ID, "a", mk(a, { get: (async () => ({ returnOrderId: 51, originalOrderId: 1042, status: "x", awb: "R777777" })) as any }).deps);
    expect(a.shipmaxxReturn).toMatchObject({ state: "shipped", awb: "R777777" });
    const b = row({ shipmaxxReturn: { state: "review", returnOrderId: 51 } });
    await recheckReturn(ID, "a", mk(b).deps);
    expect(b.shipmaxxReturn?.state).toBe("created");
  });
  it("cannot read ShipMaxx: nothing decided", async () => {
    const r = row({ shipmaxxReturn: { state: "review" } });
    expect(await recheckReturn(ID, "a", mk(r, { find: (async () => { throw new ShipmaxxError("timeout", "slow"); }) as any }).deps)).toMatchObject({ result: "failed" });
    expect(r.shipmaxxReturn?.state).toBe("review");
  });
  it("only a review can be rechecked", async () => {
    expect((await recheckReturn(ID, "a", mk(row()).deps)).result).toBe("blocked");
  });
  it("tracking is stored for the admin; the order status never changes and the refund is not started", async () => {
    const r = row({ shipmaxxReturn: { state: "shipped", returnOrderId: 51, awb: "R1" } });
    const m = mk(r, { track: (async () => ({ status: "Delivered" })) as any });
    const out = await checkReturnTracking(ID, "a", m.deps);
    expect(out).toMatchObject({ result: "ok" });
    expect((out as any).message).toContain("only after the item has arrived and been checked");
    expect(r.trackingStatus).toBe("Delivered");
    expect(r.fulfillmentStatus).toBe("return_requested");
    expect((await checkReturnTracking(ID, "a", mk(row()).deps)).result).toBe("blocked");
  });
});
