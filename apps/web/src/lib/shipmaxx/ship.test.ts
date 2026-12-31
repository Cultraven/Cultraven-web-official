// @vitest-environment node
/**
 * Step 4: "Approve and ship" (creates the AWB, spends wallet money). A fake ShipMaxx and an in-memory order store with an atomic claim.
 * Every dangerous situation from the rules file: double click, unpaid, daily limit, changed totals, timeouts, low wallet, 409.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { approveAndShip, istDay, shipBlocker, type ShipDeps, type ShipOrder, type ShipRepo } from "./ship";
import { parseCreateShipment } from "./shipments";
import { ShipmaxxError } from "./errors";
import { createMemoryStore } from "./state-store";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const NOW = new Date("2026-12-30T10:00:00Z"); // 15:30 IST
const VERIFIED = new Date("2026-12-30T09:00:00Z");

interface Row extends ShipOrder { history: { status: string; note: string }[]; trackingNumber?: string; courierName?: string; awbNote?: string; labelUrl?: string | null }
const row = (over: Partial<Row> = {}): Row => ({
  _id: ID, items: [{ sku: "tee-M", title: "Tee", size: "M", color: "Default", pricePaise: 89900, quantity: 1 }], discountPaise: 0, shippingPaise: 3900, codFeePaise: 0, totalPaise: 93800,
  paymentMethod: "razorpay", paymentStatus: "paid", codVerifiedAt: null, fulfillmentStatus: "confirmed", cancelRequestedAt: null,
  deliveryAddress: { name: "Rahul Sharma", line1: "12 MG Road", city: "Bengaluru", state: "Karnataka", pincode: "560001", phone: "9826741358" },
  shipmaxx: { state: "created", orderId: 1042, verifiedAt: VERIFIED, orderNumber: "CR-F0F0D1-64b7f0f0" }, history: [], ...over,
});

function repoFor(r: Row): ShipRepo & { row: Row } {
  return {
    row: r,
    async load() { return { ...r, shipmaxx: { ...r.shipmaxx } } as any; },
    async claim() {
      const st = r.shipmaxx?.awbState;
      if (shipBlocker(r) !== null || !(st === undefined || st === "none" || st === "failed")) return null;
      r.shipmaxx = { ...r.shipmaxx!, awbState: "creating" };
      return { ...r, shipmaxx: { ...r.shipmaxx } } as any;
    },
    async save(_id, expect, patch, h) {
      if ((r.shipmaxx?.awbState ?? "none") !== expect) return false;
      r.shipmaxx = { ...r.shipmaxx!, awbState: patch.awbState, ...(patch.awb !== undefined ? { awb: patch.awb } : {}), ...(patch.orderReview ? { state: "review", verifiedAt: null } : {}) };
      if (patch.note !== undefined) r.awbNote = patch.note;
      if (patch.labelUrl) r.labelUrl = patch.labelUrl;
      r.history.push({ status: `awb_${patch.awbState}`, note: h.note });
      return true;
    },
    async markShipped(_id, awb, courier, note) {
      r.trackingNumber = awb; if (courier) r.courierName = courier;
      if (["processing", "confirmed"].includes(r.fulfillmentStatus)) { r.fulfillmentStatus = "packed"; r.history.push({ status: "packed", note }); return true; }
      return false;
    },
  };
}

const theirsOk = (over: Record<string, unknown> = {}) => ({ orderId: 1042, paymentMethod: "prepaid", totalPrice: 938, awb: null, ...over });
let alerts: string[];
let slots: ReturnType<typeof createMemoryStore>;
const mk = (r: Row, over: Partial<ShipDeps> = {}) => {
  const repo = repoFor(r);
  const create = vi.fn(async (_id: number) => ({ awb: "AWB1234567", courier: "Delhivery", labelUrl: "https://label.example.com/x.pdf" }));
  const fetchOrder = vi.fn(async (_id: number) => theirsOk() as any);
  const quote = vi.fn(async () => ({ status: "ok", ratePaise: 9560, etaDays: 3, etaDate: null, courierName: "Delhivery", courierCode: "delhivery", carrierId: 2 }) as any);
  const deps: ShipDeps = { repo, now: () => NOW, limit: { take: (d, m) => slots.takeDailyAwb(d, m), giveBack: (d) => slots.giveBackDailyAwb(d) }, fetchOrder: fetchOrder as any, quote: quote as any, create: create as any, alert: async (k, t) => { alerts.push(`${k}: ${t}`); }, maxPerDay: () => 50, ...over };
  return { repo, create, fetchOrder, quote, deps };
};
beforeEach(() => { alerts = []; slots = createMemoryStore(); });
const day = istDay(NOW);
const used = async () => { let n = 0; while (!(await slots.takeDailyAwb("probe-" + day, n + 1).then((ok) => (ok ? (slots.giveBackDailyAwb("probe-" + day), true) : false)))) n++; return n; };
void used;

describe("shipBlocker (pure)", () => {
  it("a normal confirmed, checked order may ship", () => expect(shipBlocker(row())).toBeNull());
  it.each([
    ["online order not paid", row({ paymentStatus: "pending" })],
    ["COD order never confirmed with the code", row({ paymentMethod: "cod", paymentStatus: "pending", codVerifiedAt: null })],
    ["already shipped", row({ fulfillmentStatus: "shipped" })],
    ["cancelled", row({ fulfillmentStatus: "cancelled" })],
    ["on hold", row({ fulfillmentStatus: "on_hold" })],
    ["customer asked to cancel", row({ cancelRequestedAt: NOW })],
    ["not at ShipMaxx", row({ shipmaxx: { state: "not_sent" } })],
    ["held for review at ShipMaxx", row({ shipmaxx: { state: "review", orderId: 1 } })],
    ["not checked against ShipMaxx", row({ shipmaxx: { state: "created", orderId: 1042, verifiedAt: null } })],
    ["already has an AWB", row({ shipmaxx: { state: "created", orderId: 1042, verifiedAt: VERIFIED, awbState: "created", awb: "X123" } })],
    ["an AWB is being created", row({ shipmaxx: { state: "created", orderId: 1042, verifiedAt: VERIFIED, awbState: "creating" } })],
    ["last AWB attempt needs a person", row({ shipmaxx: { state: "created", orderId: 1042, verifiedAt: VERIFIED, awbState: "review" } })],
  ])("blocks: %s", (_n, r) => expect(shipBlocker(r)).toBeTruthy());
});

describe("the happy path", () => {
  it("creates ONE shipping number, saves it with the admin's id, moves the order to packed", async () => {
    const m = mk(row());
    const r = await approveAndShip(ID, "admin1", m.deps);
    expect(r).toEqual({ result: "created", awb: "AWB1234567", courier: "Delhivery", moved: true });
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.create).toHaveBeenCalledWith(1042);
    expect(m.repo.row.shipmaxx).toMatchObject({ awbState: "created", awb: "AWB1234567" });
    expect(m.repo.row).toMatchObject({ fulfillmentStatus: "packed", trackingNumber: "AWB1234567", courierName: "Delhivery", labelUrl: "https://label.example.com/x.pdf" });
    expect(m.repo.row.history.some((h) => h.note.includes("[admin admin1]"))).toBe(true);
  });

  it("the order is checked and the route re-checked right before spending", async () => {
    const m = mk(row());
    await approveAndShip(ID, "a", m.deps);
    expect(m.fetchOrder).toHaveBeenCalledWith(1042);
    expect(m.quote).toHaveBeenCalledWith(expect.objectContaining({ pincode: "560001", paymentType: "prepaid" }));
  });

  it("COD orders are re-checked as COD", async () => {
    const m = mk(row({ paymentMethod: "cod", paymentStatus: "pending", codVerifiedAt: NOW }), { fetchOrder: (async () => theirsOk({ paymentMethod: "cod" })) as any });
    expect((await approveAndShip(ID, "a", m.deps)).result).toBe("created");
    expect(m.quote).toHaveBeenCalledWith(expect.objectContaining({ paymentType: "cod" }));
  });

  it("an order that is already packed keeps its status (and the customer is not emailed again)", async () => {
    const m = mk(row({ fulfillmentStatus: "packed" }));
    expect(await approveAndShip(ID, "a", m.deps)).toMatchObject({ result: "created", moved: false });
  });
});

describe("only one AWB per order", () => {
  it("a double click, or two admins at once: ONE create", async () => {
    const m = mk(row());
    const rs = await Promise.all([approveAndShip(ID, "a", m.deps), approveAndShip(ID, "b", m.deps), approveAndShip(ID, "a", m.deps)]);
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(rs.filter((r) => r.result === "created")).toHaveLength(1);
    expect(rs.filter((r) => r.result === "blocked")).toHaveLength(2);
  });
  it("pressing it again after success is refused", async () => {
    const m = mk(row());
    await approveAndShip(ID, "a", m.deps);
    expect((await approveAndShip(ID, "a", m.deps)).result).toBe("blocked");
    expect(m.create).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["unpaid", row({ paymentStatus: "pending" })],
    ["COD without the code", row({ paymentMethod: "cod", paymentStatus: "pending", codVerifiedAt: null })],
    ["cancelled", row({ fulfillmentStatus: "cancelled" })],
    ["not verified at ShipMaxx", row({ shipmaxx: { state: "created", orderId: 1042, verifiedAt: null } })],
  ])("%s: refused and nothing is created or charged", async (_n, r) => {
    const m = mk(r);
    expect((await approveAndShip(ID, "a", m.deps)).result).toBe("blocked");
    expect(m.create).not.toHaveBeenCalled();
    expect(m.fetchOrder).not.toHaveBeenCalled();
  });
});

describe("daily limit", () => {
  it("stops at the limit, alerts, and lets the order be shipped tomorrow", async () => {
    const mkOrder = () => mk(row(), { maxPerDay: () => 2 });
    // use different orders against the same day counter
    const a = mkOrder(), b = mkOrder(), c = mkOrder();
    expect((await approveAndShip(ID, "x", a.deps)).result).toBe("created");
    expect((await approveAndShip(ID, "x", b.deps)).result).toBe("created");
    const third = await approveAndShip(ID, "x", c.deps);
    expect(third).toMatchObject({ result: "blocked" });
    expect((third as any).reason).toContain("limit of 2");
    expect(c.create).not.toHaveBeenCalled();
    expect(c.repo.row.shipmaxx!.awbState).toBe("none"); // released: can be shipped tomorrow
    expect(alerts.some((a) => a.startsWith(`awb-limit-${day}`))).toBe(true);
  });
});

describe("right before spending money", () => {
  it("cannot read ShipMaxx: nothing charged, order released, today's slot given back", async () => {
    const m = mk(row(), { fetchOrder: (async () => { throw new ShipmaxxError("timeout", "slow"); }) as any });
    const r = await approveAndShip(ID, "a", m.deps);
    expect(r).toMatchObject({ result: "blocked" });
    expect(m.create).not.toHaveBeenCalled();
    expect(m.repo.row.shipmaxx!.awbState).toBe("none");
    expect(await slots.takeDailyAwb(day, 1)).toBe(true); // the slot was returned
  });
  it("ShipMaxx's copy changed (total or payment type): do not ship, order goes to review", async () => {
    const m = mk(row(), { fetchOrder: (async () => theirsOk({ totalPrice: 5000 })) as any });
    const r = await approveAndShip(ID, "a", m.deps);
    expect(r).toMatchObject({ result: "blocked" });
    expect((r as any).reason).toContain("Do not ship");
    expect(m.create).not.toHaveBeenCalled();
    expect(m.repo.row.shipmaxx).toMatchObject({ state: "review", verifiedAt: null, awbState: "none" });
    expect(shipBlocker(m.repo.row)).toBeTruthy(); // cannot be shipped again until a person fixes it
  });
  it("ShipMaxx already has a shipment: it is attached, nothing is created or charged", async () => {
    const m = mk(row(), { fetchOrder: (async () => theirsOk({ awb: "EXISTING99" })) as any });
    const r = await approveAndShip(ID, "a", m.deps);
    expect(r).toMatchObject({ result: "created", awb: "EXISTING99", adopted: true });
    expect(m.create).not.toHaveBeenCalled();
    expect(m.repo.row.trackingNumber).toBe("EXISTING99");
  });
  it("no courier reaches the pincode any more: blocked", async () => {
    const m = mk(row(), { quote: (async () => ({ status: "not_serviceable", reason: "x" })) as any });
    const r = await approveAndShip(ID, "a", m.deps);
    expect(r).toMatchObject({ result: "blocked" });
    expect(m.create).not.toHaveBeenCalled();
    expect(m.repo.row.shipmaxx!.awbState).toBe("none");
  });
  it("the delivery check being unavailable does not block (ShipMaxx itself decides at create time)", async () => {
    const m = mk(row(), { quote: (async () => ({ status: "unavailable", reason: "error" })) as any });
    expect((await approveAndShip(ID, "a", m.deps)).result).toBe("created");
  });
});

describe("when creating the shipping number goes wrong", () => {
  const failWith = (e: unknown) => (async () => { throw e; }) as any;

  it("WALLET TOO LOW: nothing charged, the admins are alerted, and the admin can try again after topping up", async () => {
    const m = mk(row(), { create: failWith(new ShipmaxxError("business", "refused", { status: 400, detail: "Insufficient wallet balance to create shipment. Estimated cost: 85.0, Current balance: 40.0" })) });
    const r = await approveAndShip(ID, "a", m.deps);
    expect(r).toMatchObject({ result: "failed" });
    expect((r as any).reason).toContain("wallet is too low");
    expect(alerts.some((a) => a.startsWith("wallet-low"))).toBe(true);
    expect(m.repo.row.shipmaxx!.awbState).toBe("none");
    expect(await slots.takeDailyAwb(day, 1)).toBe(true);
    const again = mk(m.repo.row, { create: (async () => ({ awb: "AWB777777", courier: "Delhivery", labelUrl: null })) as any });
    expect((await approveAndShip(ID, "a", again.deps)).result).toBe("created");
  });

  it("KYC not approved (403): failed, alerted, not charged", async () => {
    const m = mk(row(), { create: failWith(new ShipmaxxError("forbidden", "refused", { status: 403, detail: "KYC not approved" })) });
    expect((await approveAndShip(ID, "a", m.deps)).result).toBe("failed");
    expect(alerts.some((a) => a.startsWith("awb-forbidden"))).toBe(true);
    expect(m.repo.row.shipmaxx!.awbState).toBe("none");
  });

  it("a refusal (422) is shown and the slot is returned", async () => {
    const m = mk(row(), { create: failWith(new ShipmaxxError("validation", "refused", { status: 422, detail: "pincode invalid" })) });
    expect(await approveAndShip(ID, "a", m.deps)).toMatchObject({ result: "failed" });
    expect(await slots.takeDailyAwb(day, 1)).toBe(true);
  });

  it("TIMEOUT: never retried; ShipMaxx is looked at; if the number exists it is attached", async () => {
    let looks = 0;
    const attempt = vi.fn(async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); });
    const m = mk(row(), { create: attempt as any, fetchOrder: (async () => { looks++; return looks === 1 ? theirsOk() : theirsOk({ awb: "FOUND5555" }); }) as any });
    const r = await approveAndShip(ID, "a", m.deps);
    expect(r).toMatchObject({ result: "created", awb: "FOUND5555", adopted: true });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("TIMEOUT and nothing found: held for a person, slot stays used, alerted, and a second press is refused", async () => {
    const attempt = vi.fn(async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); });
    const m = mk(row(), { create: attempt as any });
    const r = await approveAndShip(ID, "a", m.deps);
    expect(r).toMatchObject({ result: "review" });
    expect((r as any).reason).toContain("wallet may have been charged");
    expect(m.repo.row.shipmaxx!.awbState).toBe("review");
    expect(alerts.some((a) => a.startsWith("awb-review"))).toBe(true);
    expect(await slots.takeDailyAwb(day, 1)).toBe(false); // slot NOT given back
    expect((await approveAndShip(ID, "a", m.deps)).result).toBe("blocked");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("a 500 or a lost connection is treated the same way", async () => {
    for (const kind of ["server", "network"] as const) {
      const m = mk(row(), { create: failWith(new ShipmaxxError(kind, "x", { outcomeUnknown: true })) });
      expect((await approveAndShip(ID, "a", m.deps)).result).toBe("review");
    }
  });

  it("an answer that does not clearly say success + awb is NOT treated as created", async () => {
    const m = mk(row(), { create: failWith(new ShipmaxxError("bad_response", "unclear", { outcomeUnknown: true })) });
    expect((await approveAndShip(ID, "a", m.deps)).result).toBe("review");
    expect(m.repo.row.shipmaxx!.awb).toBeUndefined();
  });

  it("409 'already has an active shipment': the existing number is attached", async () => {
    let looks = 0;
    const attempt = vi.fn(async () => { throw new ShipmaxxError("conflict", "x", { status: 409 }); });
    const m = mk(row(), { create: attempt as any, fetchOrder: (async () => { looks++; return looks === 1 ? theirsOk() : theirsOk({ awb: "ACTIVE0099" }); }) as any });
    expect(await approveAndShip(ID, "a", m.deps)).toMatchObject({ result: "created", awb: "ACTIVE0099", adopted: true });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("409 but the number cannot be read: held, never a new order", async () => {
    const m = mk(row(), { create: failWith(new ShipmaxxError("conflict", "x", { status: 409 })) });
    expect((await approveAndShip(ID, "a", m.deps)).result).toBe("review");
  });

  it("an unexpected crash is contained, nothing charged", async () => {
    const m = mk(row(), { create: failWith(new TypeError("boom 9826741358")) });
    const r = await approveAndShip(ID, "a", m.deps);
    expect(r.result).toBe("failed");
    expect(JSON.stringify(r)).not.toContain("9826741358");
    expect(m.repo.row.shipmaxx!.awbState).toBe("none");
  });
});

describe("parseCreateShipment: created ONLY on success:true with an awb", () => {
  it("accepts the documented answer", () => {
    expect(parseCreateShipment({ success: true, awb: "1234567890", courier_name: "delhivery", label_url: "https://label.delhivery.com/abc" })).toEqual({ awb: "1234567890", courier: "delhivery", labelUrl: "https://label.delhivery.com/abc" });
    expect(parseCreateShipment({ success: true, awb: 1234567890 }).awb).toBe("1234567890");
  });
  it.each([
    [{ success: false, awb: "123456" }], [{ success: true }], [{ success: true, awb: "" }], [{ success: true, awb: null }], [{ awb: "123456" }], ["ok"], [null], [{ success: "true", awb: "123456" }], [{ success: true, awb: "<script>" }],
  ])("%j is NOT a created shipment (outcome unknown)", (data) => {
    try { parseCreateShipment(data); throw new Error("accepted"); } catch (e: any) { expect(e).toBeInstanceOf(ShipmaxxError); expect(e.outcomeUnknown).toBe(true); }
  });
  it("keeps only a plain https label link", () => {
    expect(parseCreateShipment({ success: true, awb: "123456", label_url: "javascript:alert(1)" }).labelUrl).toBeNull();
    expect(parseCreateShipment({ success: true, awb: "123456", label_url: "http://insecure.example.com/x" }).labelUrl).toBeNull();
  });
});

describe("istDay", () => {
  it("uses the Indian calendar day (the daily limit resets at midnight IST)", () => {
    expect(istDay(new Date("2026-12-30T18:29:00Z"))).toBe("2026-12-30");
    expect(istDay(new Date("2026-12-30T18:31:00Z"))).toBe("2026-12-31");
  });
});
