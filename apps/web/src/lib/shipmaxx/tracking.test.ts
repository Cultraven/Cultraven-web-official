// @vitest-environment node
/** Step 6: courier tracking copied into our database, status mapping, safe order moves, the batch job. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { fetchTracking, mapCourierStatus, nextOrderStatus, runTrackingBatch, trackOne, type TrackDeps, type TrackOrder, type TrackRepo, type TrackSnapshot } from "./tracking";
import { ShipmaxxError } from "./errors";

describe("mapCourierStatus", () => {
  it.each([
    ["Picked Up", "in_transit", "shipped"], ["In-Transit", "in_transit", "shipped"], ["In Transit", "in_transit", "shipped"], ["Shipped", "in_transit", "shipped"], ["Reached at Destination Hub", "in_transit", "shipped"], ["Dispatched", "in_transit", "shipped"],
    ["Out for Delivery", "out_for_delivery", "out_for_delivery"], ["OFD", "out_for_delivery", "out_for_delivery"],
    ["Delivered", "delivered", "delivered"], ["DELIVERED", "delivered", "delivered"],
    ["Undelivered", "failed", "delivery_failed"], ["Delivery attempt failed", "failed", "delivery_failed"], ["Not delivered - consignee not available", "failed", "delivery_failed"], ["Customer refused", "failed", "delivery_failed"], ["NDR", "failed", "delivery_failed"],
    ["RTO Delivered", "rto_done", "rto"], ["Returned to origin", "rto_done", "rto"], ["RTO Received at origin", "rto_done", "rto"],
    ["RTO Initiated", "rto_moving", null], ["RTO In Transit", "rto_moving", null], ["RTO Out for Delivery", "rto_moving", null],
    ["Shipment Cancelled", "cancelled", null], ["Cancelled", "cancelled", null],
    ["Pickup Pending", "pending", null], ["Pickup Scheduled", "pending", null], ["Not Picked", "pending", null], ["Manifested", "pending", null], ["Out for pickup", "pending", null], ["Order Created", "pending", null], ["Awaiting pickup", "pending", null],
    ["Something We Never Heard Of", "unknown", null], ["", "unknown", null],
  ] as const)("%s -> %s", (raw, kind, target) => {
    expect(mapCourierStatus(raw)).toEqual({ kind, target });
  });
  it("'undelivered' is never read as 'delivered'", () => {
    expect(mapCourierStatus("Undelivered").target).toBe("delivery_failed");
    expect(mapCourierStatus("Not Delivered").target).toBe("delivery_failed");
    expect(mapCourierStatus("RTO Delivered").target).toBe("rto");
  });
});

describe("nextOrderStatus: forward only, finished and held orders are never overridden", () => {
  it.each([
    ["packed", "shipped", "shipped"], ["packed", "out_for_delivery", "out_for_delivery"], ["packed", "delivered", "delivered"], ["shipped", "out_for_delivery", "out_for_delivery"], ["shipped", "delivered", "delivered"], ["out_for_delivery", "delivered", "delivered"],
    ["shipped", "delivery_failed", "delivery_failed"], ["out_for_delivery", "delivery_failed", "delivery_failed"], ["packed", "delivery_failed", "delivery_failed"],
    ["delivery_failed", "out_for_delivery", "out_for_delivery"], ["delivery_failed", "delivered", "delivered"], ["delivery_failed", "shipped", "shipped"],
    ["shipped", "rto", "rto"], ["out_for_delivery", "rto", "rto"], ["delivery_failed", "rto", "rto"],
  ])("%s + courier says %s -> %s", (cur, target, expected) => expect(nextOrderStatus(cur, target as any)).toBe(expected));

  it.each([
    ["out_for_delivery", "shipped"], ["delivered", "shipped"], ["shipped", "shipped"], ["shipped", null], ["packed", "rto"], ["confirmed", "rto"], ["delivery_failed", "delivery_failed"],
    ["cancelled", "delivered"], ["cancelled", "shipped"], ["returned", "delivered"], ["rto", "delivered"], ["return_requested", "delivered"], ["delivered", "out_for_delivery"], ["delivered", "delivery_failed"], ["on_hold", "shipped"],
  ])("%s + courier says %s -> no change", (cur, target) => expect(nextOrderStatus(cur, target as any)).toBeNull());
});

describe("fetchTracking", () => {
  const answer = (data: unknown) => vi.fn(async () => ({ status: 200, data, contentType: "application/json" }));
  it("reads the documented shape, sorts the history, and keeps plain text only", async () => {
    const r = await fetchTracking("AWB1234567", answer({ awb: "AWB1234567", current_status: "In-Transit", history: [
      { status: "In-Transit", timestamp: "2024-01-15T18:00:00", location: "Delhi Hub" },
      { status: "Picked Up", timestamp: "2024-01-15T10:30:00", location: "<b>Mumbai</b> Hub" },
    ] }) as any);
    expect(r.status).toBe("In-Transit");
    expect(r.events.map((e) => e.status)).toEqual(["Picked Up", "In-Transit"]);
    expect(r.events[0].location).toBe("Mumbai Hub");
    expect(r.location).toBe("Delhi Hub");
    expect(r.at).toEqual(new Date("2024-01-15T18:00:00"));
  });
  it("odd times and missing history are fine", async () => {
    const r = await fetchTracking("AWB1234567", answer({ current_status: "Picked Up", history: [{ status: "Picked Up", timestamp: "not a date" }] }) as any);
    expect(r.events[0].at).toBeNull();
    expect((await fetchTracking("AWB1234567", answer({ current_status: "Picked Up" }) as any)).events).toEqual([]);
  });
  it("a strange answer, or a strange shipping number, is an error", async () => {
    await expect(fetchTracking("AWB1234567", answer({ nope: 1 }) as any)).rejects.toBeInstanceOf(ShipmaxxError);
    const request = vi.fn();
    await expect(fetchTracking("x y", request as any)).rejects.toBeInstanceOf(ShipmaxxError);
    expect(request).not.toHaveBeenCalled();
  });
});

// ── trackOne and the batch, with an in-memory store ──
interface Row extends TrackOrder { snapshot?: TrackSnapshot; checkedAt?: Date; history: { status: string; note: string }[]; adminNotes: string[]; deliveredAt?: Date | null }
const row = (id: string, over: Partial<Row> = {}): Row => ({ _id: id, paymentMethod: "razorpay", paymentStatus: "paid", fulfillmentStatus: "shipped", shipmaxx: { awb: `AWB${id}`, awbState: "created" }, history: [], adminNotes: [], ...over });
function repoFor(rows: Row[]): TrackRepo {
  const find = (id: string) => rows.find((r) => String(r._id) === id) ?? null;
  return {
    async listDue(now, minAge, limit) { return rows.filter((r) => ["packed", "shipped", "out_for_delivery", "delivery_failed"].includes(r.fulfillmentStatus) && r.shipmaxx?.awbState === "created" && (!r.checkedAt || r.checkedAt.getTime() < now.getTime() - minAge)).sort((a, b) => (a.checkedAt?.getTime() ?? 0) - (b.checkedAt?.getTime() ?? 0)).slice(0, limit); },
    async load(id) { const r = find(id); return r ? { ...r } : null; },
    async saveSnapshot(id, snap, now) { const r = find(id)!; r.snapshot = snap; r.checkedAt = now; },
    async moveStatus(id, from, to, ch, now) { const r = find(id)!; if (r.fulfillmentStatus !== from) return false; r.fulfillmentStatus = to; if (ch.deliveredAt) r.deliveredAt = ch.deliveredAt; if (ch.refundPending) r.paymentStatus = "refund_pending"; r.history.push({ status: to, note: ch.note }); if (ch.adminNote) r.adminNotes.push(ch.adminNote); void now; return true; },
  };
}
const NOW = new Date("2026-12-30T10:00:00Z");
const snap = (status: string, events: TrackSnapshot["events"] = []): TrackSnapshot => ({ status, location: "Indore", at: NOW, events });
let notified: string[]; let released: string[]; let alerts: string[];
const mk = (rows: Row[], status: string | (() => string), over: Partial<TrackDeps> = {}) => {
  const fetch = vi.fn(async (_awb: string) => snap(typeof status === "function" ? status() : status));
  const deps: TrackDeps = { repo: repoFor(rows), fetch: fetch as any, now: () => NOW, notify: async (id, s) => { notified.push(`${id}:${s}`); }, releaseStock: async (id) => { released.push(id); }, alert: async (k, t) => { alerts.push(`${k}: ${t}`); }, ...over };
  return { deps, fetch };
};
beforeEach(() => { notified = []; released = []; alerts = []; });

describe("trackOne", () => {
  it("out for delivery: the order moves, the customer is told, our copy of the courier words is saved", async () => {
    const rows = [row("1")];
    const r = await trackOne("1", mk(rows, "Out for Delivery").deps);
    expect(r).toMatchObject({ result: "updated", moved: "out_for_delivery" });
    expect(rows[0].fulfillmentStatus).toBe("out_for_delivery");
    expect(rows[0].snapshot?.status).toBe("Out for Delivery");
    expect(notified).toEqual(["1:out_for_delivery"]);
  });

  it("delivered: delivery date comes from the courier's own time; an ONLINE order is simply delivered", async () => {
    const at = new Date("2026-12-29T14:00:00Z");
    const rows = [row("1")];
    await trackOne("1", mk(rows, () => "Delivered", { fetch: (async () => snap("Delivered", [{ status: "Out for Delivery", location: "", at: new Date("2026-12-29T09:00:00Z") }, { status: "Delivered", location: "Bengaluru", at }])) as any }).deps);
    expect(rows[0].fulfillmentStatus).toBe("delivered");
    expect(rows[0].deliveredAt).toEqual(at);
    expect(rows[0].adminNotes).toHaveLength(0);
  });

  it("a delivered COD parcel is NOT marked paid automatically: the admin is reminded to reconcile the cash", async () => {
    const rows = [row("1", { paymentMethod: "cod", paymentStatus: "pending" })];
    await trackOne("1", mk(rows, "Delivered").deps);
    expect(rows[0].paymentStatus).toBe("pending");
    expect(rows[0].adminNotes[0]).toContain("Mark the payment as paid when the money reaches you");
  });

  it("returned to origin: the order closes, a paid one goes to refund pending, stock goes back", async () => {
    const rows = [row("1", { fulfillmentStatus: "delivery_failed" })];
    expect(await trackOne("1", mk(rows, "RTO Delivered").deps)).toMatchObject({ moved: "rto" });
    expect(rows[0].paymentStatus).toBe("refund_pending");
    expect(released).toEqual(["1"]);
  });

  it("a failed attempt moves it to 'delivery failed' and tells the customer", async () => {
    const rows = [row("1", { fulfillmentStatus: "out_for_delivery" })];
    await trackOne("1", mk(rows, "Undelivered").deps);
    expect(rows[0].fulfillmentStatus).toBe("delivery_failed");
    expect(notified).toEqual(["1:delivery_failed"]);
  });

  it("the same courier status twice does nothing the second time (no second email)", async () => {
    const rows = [row("1")];
    const m = mk(rows, "Out for Delivery");
    await trackOne("1", m.deps);
    expect((await trackOne("1", m.deps)).result).toBe("unchanged");
    expect(notified).toHaveLength(1);
  });

  it("an older courier status never moves an order backwards", async () => {
    const rows = [row("1", { fulfillmentStatus: "out_for_delivery" })];
    expect((await trackOne("1", mk(rows, "In-Transit").deps)).result).toBe("unchanged");
    expect(rows[0].fulfillmentStatus).toBe("out_for_delivery");
  });

  it("an unknown status changes nothing about the order, is stored for customers, and alerts the admins", async () => {
    const rows = [row("1")];
    const r = await trackOne("1", mk(rows, "Quantum Entanglement").deps);
    expect(r).toMatchObject({ result: "unchanged", status: "Quantum Entanglement" });
    expect(rows[0].fulfillmentStatus).toBe("shipped");
    expect(rows[0].snapshot?.status).toBe("Quantum Entanglement");
    expect(alerts[0]).toContain("Quantum Entanglement");
  });

  it("ShipMaxx says cancelled: nothing is changed on our side, the admins are told", async () => {
    const rows = [row("1")];
    await trackOne("1", mk(rows, "Shipment Cancelled").deps);
    expect(rows[0].fulfillmentStatus).toBe("shipped");
    expect(alerts[0]).toContain("cancelled");
  });

  it.each([["delivered"], ["cancelled"], ["returned"], ["rto"]])("tracking stops for %s orders: ShipMaxx is not even asked", async (st) => {
    const rows = [row("1", { fulfillmentStatus: st })];
    const m = mk(rows, "Delivered");
    expect((await trackOne("1", m.deps)).result).toBe("skipped");
    expect(m.fetch).not.toHaveBeenCalled();
  });

  it("no shipping number, or a cancelled one: skipped", async () => {
    for (const shipmaxx of [{}, { awb: "AWB1", awbState: "cancelled" }, { awb: "AWB1", awbState: "review" }]) {
      const m = mk([row("1", { shipmaxx: shipmaxx as any })], "Delivered");
      expect((await trackOne("1", m.deps)).result).toBe("skipped");
      expect(m.fetch).not.toHaveBeenCalled();
    }
  });

  it("ShipMaxx trouble changes nothing and is reported as an error, not a crash", async () => {
    const rows = [row("1")];
    const r = await trackOne("1", mk(rows, "x", { fetch: (async () => { throw new ShipmaxxError("timeout", "slow"); }) as any }).deps);
    expect(r).toEqual({ result: "error", reason: "timeout" });
    expect(rows[0].fulfillmentStatus).toBe("shipped");
    expect(rows[0].snapshot).toBeUndefined();
  });

  it("two checks racing: only one moves the order and emails the customer", async () => {
    const rows = [row("1")];
    const m = mk(rows, "Out for Delivery");
    await Promise.all([trackOne("1", m.deps), trackOne("1", m.deps)]);
    expect(notified).toEqual(["1:out_for_delivery"]);
  });
});

describe("the scheduled batch", () => {
  it("checks the orders that waited longest, at most `limit`, and skips ones checked recently", async () => {
    const rows = [row("1"), row("2", { checkedAt: new Date(NOW.getTime() - 3_600_000) }), row("3", { checkedAt: new Date(NOW.getTime() - 60_000) }), row("4", { fulfillmentStatus: "delivered" })];
    const m = mk(rows, "In-Transit");
    const r = await runTrackingBatch({ limit: 5 }, m.deps);
    expect(r).toMatchObject({ checked: 2, unchanged: 2, errors: 0 });
    expect(m.fetch.mock.calls.map((c) => c[0])).toEqual(["AWB1", "AWB2"]);
  });
  it("respects the limit", async () => {
    const rows = [row("1"), row("2"), row("3")];
    expect((await runTrackingBatch({ limit: 2 }, mk(rows, "In-Transit").deps)).checked).toBe(2);
  });
  it("counts updates and keeps going after a failed order", async () => {
    const rows = [row("1"), row("2")];
    let n = 0;
    const m = mk(rows, "x", { fetch: (async () => { n++; if (n === 1) throw new ShipmaxxError("timeout", "slow"); return snap("Out for Delivery"); }) as any });
    expect(await runTrackingBatch({}, m.deps)).toMatchObject({ checked: 2, updated: 1, errors: 1 });
  });
  it("stops at once when ShipMaxx says it is busy or the login is rejected", async () => {
    const rows = [row("1"), row("2"), row("3")];
    const busy = vi.fn(async () => { throw new ShipmaxxError("rate_limit", "busy"); });
    const m = mk(rows, "x", { fetch: busy as any });
    const r = await runTrackingBatch({}, m.deps);
    expect(r).toMatchObject({ checked: 1, errors: 1, stoppedEarly: "rate_limit" });
    expect(busy).toHaveBeenCalledTimes(1);
  });
  it("stops when the time budget is used", async () => {
    const rows = [row("1"), row("2"), row("3")];
    let t = NOW.getTime();
    const m = mk(rows, "In-Transit", { now: () => new Date((t += 20_000)) });
    const r = await runTrackingBatch({ budgetMs: 45_000 }, m.deps);
    expect(r.stoppedEarly).toBe("time budget used");
    expect(r.checked).toBeLessThan(3);
  });
});
