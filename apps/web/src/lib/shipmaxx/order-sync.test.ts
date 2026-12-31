// @vitest-environment node
/**
 * Step 3: sending a confirmed order to ShipMaxx. Real situations, with a fake ShipMaxx and an in-memory order store whose claim is
 * atomic like the database one: only confirmed orders, one creator, timeouts held (never retried), mismatches held, admin actions.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { linkShipmaxxOrder, syncShipmaxxOrder, type SyncDeps, type SyncRepo } from "./order-sync";
import { ShipmaxxError } from "./errors";
import type { ShipmaxxState } from "@/lib/models/Order";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const NOW = new Date("2026-12-30T10:00:00Z");

interface Row { _id: string; items: any[]; discountPaise: number; shippingPaise: number; codFeePaise: number; totalPaise: number; paymentMethod: "razorpay" | "cod"; paymentStatus: string; codVerifiedAt: Date | null; fulfillmentStatus: string; deliveryAddress: any; shipmaxx?: { state: ShipmaxxState; orderId?: number; note?: string; verifiedAt?: Date | null; attempts?: number }; history: { status: string; note: string; by: string }[] }
const row = (over: Partial<Row> = {}): Row => ({
  _id: ID, items: [{ sku: "tee-M", title: "Tee", size: "M", color: "Default", pricePaise: 89900, quantity: 1 }], discountPaise: 0, shippingPaise: 3900, codFeePaise: 0, totalPaise: 93800,
  paymentMethod: "razorpay", paymentStatus: "paid", codVerifiedAt: null, fulfillmentStatus: "processing",
  deliveryAddress: { name: "Rahul Sharma", line1: "12 MG Road", city: "Bengaluru", state: "Karnataka", pincode: "560001", phone: "9826741358" }, history: [], ...over,
});

function memoryRepo(r: Row): SyncRepo & { row: Row } {
  return {
    row: r,
    async claim(id, from) {
      const st = r.shipmaxx?.state ?? "not_sent";
      const confirmed = (r.paymentMethod === "razorpay" && r.paymentStatus === "paid") || (r.paymentMethod === "cod" && r.codVerifiedAt !== null);
      if (id !== r._id || ["cancelled", "rto", "returned"].includes(r.fulfillmentStatus) || !from.includes(st) || !confirmed) return null;
      r.shipmaxx = { ...(r.shipmaxx ?? {}), state: "creating", attempts: (r.shipmaxx?.attempts ?? 0) + 1 };
      return { ...r } as any;
    },
    async save(id, expect, patch, h) {
      if ((r.shipmaxx?.state ?? "not_sent") !== expect) return false;
      r.shipmaxx = { ...(r.shipmaxx ?? { state: "not_sent" }), state: patch.state, ...(patch.orderId !== undefined ? { orderId: patch.orderId } : {}), ...(patch.note !== undefined ? { note: patch.note } : {}), ...(patch.verified ? { verifiedAt: NOW } : {}) };
      r.history.push({ status: `shipmaxx_${patch.state}`, note: h.note, by: h.by });
      return true;
    },
    async load() { return { ...r } as any; },
  };
}

const ok = (over: Partial<{ orderId: number; paymentMethod: string; totalPrice: number }> = {}) => ({ orderId: 1042, paymentMethod: "prepaid", totalPrice: 938, awb: null, ...over });
let alerts: string[];
const mk = (r: Row, over: Partial<SyncDeps> = {}) => {
  const repo = memoryRepo(r);
  const create = vi.fn(async (_p: any) => ({ orderId: 1042 }));
  const fetchOrder = vi.fn(async (_id: number) => ok());
  const deps: SyncDeps = { repo, enabled: () => true, now: () => NOW, create: create as any, fetchOrder: fetchOrder as any, ids: () => ({ pickupAddressId: 28, channelId: 3 }), pkg: () => ({ lengthCm: 30, widthCm: 25, heightCmPerPiece: 2 }), alert: async (k, t) => { alerts.push(`${k}: ${t}`); }, ...over };
  return { repo, create, fetchOrder, deps };
};
beforeEach(() => { alerts = []; });

describe("who is sent", () => {
  it("a paid online order is created at ShipMaxx as 'prepaid', then fetched back and checked", async () => {
    const m = mk(row());
    const r = await syncShipmaxxOrder(ID, {}, m.deps);
    expect(r.result).toBe("created");
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(m.create.mock.calls[0][0]).toMatchObject({ payment_method: "prepaid", pickup_address_id: 28, channel_id: 3 });
    expect(m.fetchOrder).toHaveBeenCalledWith(1042);
    expect(m.repo.row.shipmaxx).toMatchObject({ state: "created", orderId: 1042, verifiedAt: NOW });
    expect(m.repo.row.history.map((h) => h.status)).toEqual(["shipmaxx_created", "shipmaxx_created"]);
  });

  it("a COD order confirmed by the emailed code goes as 'cod'", async () => {
    const m = mk(row({ paymentMethod: "cod", paymentStatus: "pending", codVerifiedAt: NOW, codFeePaise: 3300, totalPaise: 97100 }), { fetchOrder: (async () => ok({ paymentMethod: "cod", totalPrice: 971 })) as any });
    expect((await syncShipmaxxOrder(ID, {}, m.deps)).result).toBe("created");
    expect(m.create.mock.calls[0][0]).toMatchObject({ payment_method: "cod", other_charges: 0 }); // the COD fee is inside shipping_charges
  });

  it.each([
    ["online order whose payment is still pending", row({ paymentStatus: "pending" })],
    ["online order whose payment failed", row({ paymentStatus: "failed" })],
    ["COD order that was never confirmed with the code", row({ paymentMethod: "cod", paymentStatus: "pending", codVerifiedAt: null })],
    ["cancelled order", row({ fulfillmentStatus: "cancelled" })],
  ])("%s: nothing is sent", async (_n, r) => {
    const m = mk(r);
    expect((await syncShipmaxxOrder(ID, {}, m.deps)).result).toBe("skipped");
    expect(m.create).not.toHaveBeenCalled();
  });

  it("does nothing while the owner has automatic sending switched off", async () => {
    const m = mk(row(), { enabled: () => false });
    expect(await syncShipmaxxOrder(ID, {}, m.deps)).toMatchObject({ result: "skipped" });
    expect(m.create).not.toHaveBeenCalled();
  });
});

describe("only one ShipMaxx order per order", () => {
  it("verify + webhook + a double click at once: ONE create", async () => {
    const m = mk(row());
    const results = await Promise.all([syncShipmaxxOrder(ID, {}, m.deps), syncShipmaxxOrder(ID, {}, m.deps), syncShipmaxxOrder(ID, {}, m.deps)]);
    expect(m.create).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.result === "created")).toHaveLength(1);
    expect(results.filter((r) => r.result === "skipped")).toHaveLength(2);
  });

  it("an order that already exists at ShipMaxx is never created again", async () => {
    const m = mk(row());
    await syncShipmaxxOrder(ID, {}, m.deps);
    expect((await syncShipmaxxOrder(ID, {}, m.deps)).result).toBe("skipped");
    expect(m.create).toHaveBeenCalledTimes(1);
  });
});

describe("when ShipMaxx trouble happens", () => {
  it("TIMEOUT on create: held for review, NOT retried, admin alerted, and the note says what to check", async () => {
    const m = mk(row(), { create: (async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); }) as any });
    const r = await syncShipmaxxOrder(ID, {}, m.deps);
    expect(r.result).toBe("review");
    expect(m.fetchOrder).not.toHaveBeenCalled();
    expect(m.repo.row.shipmaxx).toMatchObject({ state: "review" });
    expect(m.repo.row.shipmaxx!.note).toMatch(/search ShipMaxx for CR-/);
    expect(alerts).toHaveLength(1);
    // and a repeated trigger does not try again by itself
    expect((await syncShipmaxxOrder(ID, {}, m.deps)).result).toBe("skipped");
  });

  it("a 500 or a lost connection on create is held the same way", async () => {
    for (const kind of ["server", "network"] as const) {
      const m = mk(row(), { create: (async () => { throw new ShipmaxxError(kind, "x", { outcomeUnknown: true }); }) as any });
      expect((await syncShipmaxxOrder(ID, {}, m.deps)).result).toBe("review");
    }
  });

  it("ShipMaxx refuses (422): marked failed with the reason, alerted, not retried automatically", async () => {
    const refuse = vi.fn(async () => { throw new ShipmaxxError("validation", "refused", { status: 422, detail: "customer.pincode: invalid value" }); });
    const m = mk(row(), { create: refuse as any });
    const r = await syncShipmaxxOrder(ID, {}, m.deps);
    expect(r.result).toBe("failed");
    expect(m.repo.row.shipmaxx!.note).toContain("customer.pincode: invalid value");
    expect(alerts).toHaveLength(1);
    expect((await syncShipmaxxOrder(ID, {}, m.deps)).result).toBe("skipped");
    expect(refuse).toHaveBeenCalledTimes(1);
  });

  it("an unknown crash is contained and held as failed, with no phone number in the note", async () => {
    const m = mk(row(), { create: (async () => { throw new TypeError("boom 9826741358"); }) as any });
    const r = await syncShipmaxxOrder(ID, {}, m.deps);
    expect(r.result).toBe("failed");
    expect(JSON.stringify(m.repo.row.shipmaxx)).not.toContain("9826741358");
  });

  it("missing parcel size settings: held as failed, nothing is sent, nothing guessed", async () => {
    const m = mk(row(), { pkg: () => { throw new ShipmaxxError("config", "Parcel size is not set up: SHIPMAXX_PACKAGE_LENGTH_CM"); } });
    const r = await syncShipmaxxOrder(ID, {}, m.deps);
    expect(r.result).toBe("failed");
    expect(m.create).not.toHaveBeenCalled();
    expect(m.repo.row.shipmaxx!.note).toContain("SHIPMAXX_PACKAGE_LENGTH_CM");
  });

  it("the ShipMaxx order id is saved even if the check afterwards fails; it stays 'created' but NOT verified", async () => {
    const m = mk(row(), { fetchOrder: (async () => { throw new ShipmaxxError("timeout", "slow"); }) as any });
    const r = await syncShipmaxxOrder(ID, {}, m.deps);
    expect(r.result).toBe("created");
    expect(m.repo.row.shipmaxx).toMatchObject({ state: "created", orderId: 1042 });
    expect(m.repo.row.shipmaxx!.verifiedAt).toBeUndefined();
  });
});

describe("the check after creating", () => {
  it("a different total at ShipMaxx: held, 'do not ship', alerted", async () => {
    const m = mk(row({ paymentMethod: "cod", paymentStatus: "pending", codVerifiedAt: NOW, totalPaise: 97100, codFeePaise: 3300 }), { fetchOrder: (async () => ok({ paymentMethod: "cod", totalPrice: 938 })) as any });
    const r = await syncShipmaxxOrder(ID, {}, m.deps);
    expect(r.result).toBe("review");
    expect(m.repo.row.shipmaxx).toMatchObject({ state: "review", orderId: 1042 });
    expect(m.repo.row.shipmaxx!.verifiedAt).toBeUndefined();
    expect(m.repo.row.history.at(-1)!.note).toContain("Do not ship");
    expect(alerts).toHaveLength(1);
  });

  it("paid online but ShipMaxx shows it as COD (the customer would pay twice): held", async () => {
    const m = mk(row(), { fetchOrder: (async () => ok({ paymentMethod: "cod" })) as any });
    expect((await syncShipmaxxOrder(ID, {}, m.deps)).result).toBe("review");
  });
});

describe("admin actions", () => {
  it("'send' retries a failed order once the cause is fixed", async () => {
    const r = row({ shipmaxx: { state: "failed" } });
    const m = mk(r);
    expect((await syncShipmaxxOrder(ID, { manual: true, from: ["not_sent", "failed"], actorId: "admin1" }, m.deps)).result).toBe("created");
    expect(r.history[0].by).toBe("admin");
    expect(r.history[0].note).toContain("[admin admin1]");
  });

  it("'send' cannot touch an order in review (a person must check ShipMaxx first)", async () => {
    const m = mk(row({ shipmaxx: { state: "review" } }));
    expect((await syncShipmaxxOrder(ID, { manual: true, from: ["not_sent", "failed"] }, m.deps)).result).toBe("skipped");
    expect(m.create).not.toHaveBeenCalled();
  });

  it("'resend' from review works only because the admin said they checked", async () => {
    const m = mk(row({ shipmaxx: { state: "review" } }));
    expect((await syncShipmaxxOrder(ID, { manual: true, from: ["review"] }, m.deps)).result).toBe("created");
  });

  it("'link' attaches an existing ShipMaxx order only if it matches ours", async () => {
    const r = row({ shipmaxx: { state: "review" } });
    const m = mk(r);
    expect(await linkShipmaxxOrder(ID, 1042, m.deps)).toEqual({ ok: true });
    expect(r.shipmaxx).toMatchObject({ state: "created", orderId: 1042, verifiedAt: NOW });

    const r2 = row({ shipmaxx: { state: "review" } });
    const bad = mk(r2, { fetchOrder: (async () => ok({ totalPrice: 5 })) as any });
    expect(await linkShipmaxxOrder(ID, 1042, bad.deps)).toMatchObject({ ok: false });
    expect(r2.shipmaxx!.state).toBe("review");
  });

  it("'link' refuses an order that is already created, and junk ids", async () => {
    const m = mk(row({ shipmaxx: { state: "created", orderId: 1 } }));
    expect(await linkShipmaxxOrder(ID, 2, m.deps)).toMatchObject({ ok: false });
    expect(await linkShipmaxxOrder(ID, -1, m.deps)).toMatchObject({ ok: false });
    expect(await linkShipmaxxOrder(ID, 1.5, m.deps)).toMatchObject({ ok: false });
  });
});
