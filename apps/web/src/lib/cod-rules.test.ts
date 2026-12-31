// @vitest-environment node
/** COD limits per phone number (owner-approved suggested values): 2 open orders, 3 per day, blocked after 2 refused parcels. */
import { describe, it, expect } from "vitest";
import { codBlockReason, OPEN_ORDER_STATUSES } from "./cod-rules";

const NOW = new Date("2026-12-30T10:00:00Z");
/** counts by what is being asked: refused / open / today */
const counter = (n: { refused?: number; open?: number; today?: number }) => {
  const seen: any[] = [];
  const fn = async (f: Record<string, any>) => { seen.push(f); if (f.fulfillmentStatus?.$in?.includes("rto")) return n.refused ?? 0; if (f.fulfillmentStatus) return n.open ?? 0; return n.today ?? 0; };
  return Object.assign(fn, { seen });
};

describe("COD limits per phone", () => {
  it("a normal customer is allowed", async () => {
    expect(await codBlockReason("9826741358", { count: counter({ refused: 1, open: 1, today: 2 }), now: () => NOW })).toBeNull();
  });
  it("2 refused parcels: online payment only", async () => {
    const r = await codBlockReason("9826741358", { count: counter({ refused: 2 }), now: () => NOW });
    expect(r?.code).toBe("COD_BLOCKED");
    expect(r?.error).toMatch(/pay online/i);
  });
  it("2 COD orders still on the way: wait", async () => {
    expect((await codBlockReason("9826741358", { count: counter({ open: 2 }), now: () => NOW }))?.code).toBe("COD_LIMIT");
  });
  it("3 COD orders in 24 hours: try tomorrow", async () => {
    const r = await codBlockReason("9826741358", { count: counter({ today: 3 }), now: () => NOW });
    expect(r?.code).toBe("COD_LIMIT");
    expect(r?.error).toMatch(/tomorrow/i);
  });
  it("only COD orders of THIS phone number are counted, over the right window and statuses", async () => {
    const c = counter({});
    await codBlockReason("9826741358", { count: c, now: () => NOW });
    for (const f of c.seen) expect(f).toMatchObject({ paymentMethod: "cod", "deliveryAddress.phone": "9826741358" });
    expect(c.seen.find((f) => f.createdAt)?.createdAt.$gte).toEqual(new Date(NOW.getTime() - 24 * 3_600_000));
    expect(c.seen.find((f) => f.fulfillmentStatus?.$in?.includes("shipped"))?.fulfillmentStatus.$in).toEqual([...OPEN_ORDER_STATUSES]);
    expect(OPEN_ORDER_STATUSES).not.toContain("delivered");
    expect(OPEN_ORDER_STATUSES).not.toContain("cancelled");
  });
});
