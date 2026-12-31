// @vitest-environment node
/**
 * Step 5: cancelling a shipping number, label download, and checking a held number.
 * The key rule: HTTP 200 with success:false means the cancellation FAILED: no cancel, no restock, no refund.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { cancelShipment, cancelShippingNumber, type CancelDeps, type CancelOrder, type CancelRepo } from "./cancel";
import { resolveAwbReview, type ReviewRepo } from "./awb-review";
import { downloadLabel, isPdf } from "./labels";
import { ShipmaxxError } from "./errors";
import type { AwbState } from "@/lib/models/Order";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const NOW = new Date("2026-12-30T10:00:00Z");
interface Row extends CancelOrder { history: string[]; awbNote?: string; orderCancelled?: boolean; reason?: string; trackingNumber?: string; shipmaxx: NonNullable<CancelOrder["shipmaxx"]> & { awbCancelledAt?: Date } }
const row = (over: Partial<Row> = {}): Row => ({ _id: ID, paymentStatus: "paid", fulfillmentStatus: "packed", shipmaxx: { state: "created", orderId: 1042, awb: "AWB1234567", awbState: "created", orderNumber: "CR-F0F0D1-64b7f0f0" }, history: [], ...over });

function repoFor(r: Row): CancelRepo & { row: Row } {
  return {
    row: r,
    async load() { return { ...r, shipmaxx: { ...r.shipmaxx } }; },
    async claim() { if (r.shipmaxx.awbState !== "created" || ["delivered", "returned", "cancelled", "rto", "return_requested"].includes(r.fulfillmentStatus)) return null; r.shipmaxx.awbState = "cancelling"; return { ...r, shipmaxx: { ...r.shipmaxx } }; },
    async save(_id, expect, patch, h) {
      if (r.shipmaxx.awbState !== expect) return false;
      r.shipmaxx.awbState = patch.awbState; r.awbNote = patch.note; if (patch.cancelled) { r.shipmaxx.state = "cancelled"; r.shipmaxx.awbCancelledAt = NOW; }
      r.history.push(h.note); return true;
    },
    async cancelOrder(_id, reason, wasPaid, note) {
      if (["delivered", "returned", "cancelled", "rto", "return_requested"].includes(r.fulfillmentStatus)) return false;
      r.fulfillmentStatus = "cancelled"; r.reason = reason; if (wasPaid) r.paymentStatus = "refund_pending"; r.history.push(note); return true;
    },
  };
}
let alerts: string[];
const mk = (r: Row, cancel: unknown) => {
  const repo = repoFor(r);
  const fn = vi.fn(cancel as any);
  const deps: CancelDeps = { repo, now: () => NOW, cancel: fn as any, alert: async (k, t) => { alerts.push(`${k}: ${t}`); } };
  return { repo, fn, deps };
};
const ok = async () => ({ cancelled: true, message: "" });
beforeEach(() => { alerts = []; });
const opts = { reason: "Customer changed their mind", alsoCancelOrder: false };

describe("cancelShipment (the ShipMaxx call)", () => {
  it("success:true is a cancellation", async () => {
    const request = vi.fn(async () => ({ status: 200, data: { success: true, message: "Shipment cancelled successfully" }, contentType: "application/json" }));
    expect(await cancelShipment("AWB1234567", "reason", request as any)).toEqual({ cancelled: true, message: "Shipment cancelled successfully" });
    expect(request).toHaveBeenCalledWith({ method: "POST", path: "/shipping/cancel-shipment", kind: "write", json: { awb: "AWB1234567", cancellation_reason: "reason" } });
  });
  it("HTTP 200 with success:false is NOT a cancellation", async () => {
    const request = vi.fn(async () => ({ status: 200, data: { success: false, message: "Cancellation failed: shipment already in transit" }, contentType: "application/json" }));
    expect(await cancelShipment("AWB1234567", "r", request as any)).toMatchObject({ cancelled: false, message: expect.stringContaining("in transit") });
  });
  it("an unclear answer is 'outcome unknown', never 'failed'", async () => {
    for (const data of [{}, "ok", null, { success: "yes" }]) {
      const e: any = await cancelShipment("AWB1234567", "r", (async () => ({ status: 200, data, contentType: "application/json" })) as any).catch((x) => x);
      expect(e).toBeInstanceOf(ShipmaxxError);
      expect(e.outcomeUnknown).toBe(true);
    }
  });
  it("refuses an odd shipping number before calling", async () => {
    const request = vi.fn();
    await expect(cancelShipment("../x", "r", request as any)).rejects.toBeInstanceOf(ShipmaxxError);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("cancelShippingNumber", () => {
  it("success: the number is cancelled; the order and refund are untouched unless asked", async () => {
    const m = mk(row(), ok);
    expect(await cancelShippingNumber(ID, "admin1", opts, m.deps)).toEqual({ result: "cancelled", orderCancelled: false, refundPending: false });
    expect(m.repo.row.shipmaxx).toMatchObject({ awbState: "cancelled", state: "cancelled" });
    expect(m.repo.row.fulfillmentStatus).toBe("packed");
    expect(m.repo.row.paymentStatus).toBe("paid");
    expect(m.repo.row.history[0]).toContain("[admin admin1]");
  });

  it("success + 'also cancel the order': a paid order goes to refund-pending (the refund itself stays the existing routine)", async () => {
    const m = mk(row(), ok);
    expect(await cancelShippingNumber(ID, "a", { ...opts, alsoCancelOrder: true }, m.deps)).toEqual({ result: "cancelled", orderCancelled: true, refundPending: true });
    expect(m.repo.row).toMatchObject({ fulfillmentStatus: "cancelled", paymentStatus: "refund_pending", reason: "Customer changed their mind" });
  });

  it("an unpaid COD order is cancelled with nothing to refund", async () => {
    const m = mk(row({ paymentStatus: "pending" }), ok);
    expect(await cancelShippingNumber(ID, "a", { ...opts, alsoCancelOrder: true }, m.deps)).toEqual({ result: "cancelled", orderCancelled: true, refundPending: false });
    expect(m.repo.row.paymentStatus).toBe("pending");
  });

  it("success:false (e.g. already in transit): NOTHING happens - number stays active, order not cancelled, no refund, no restock", async () => {
    const m = mk(row(), async () => ({ cancelled: false, message: "Cancellation failed: shipment already in transit" }));
    const r = await cancelShippingNumber(ID, "a", { ...opts, alsoCancelOrder: true }, m.deps);
    expect(r).toMatchObject({ result: "failed" });
    expect((r as any).reason).toContain("in transit");
    expect((r as any).reason).toContain("Nothing was cancelled, restocked or refunded");
    expect(m.repo.row.shipmaxx).toMatchObject({ awbState: "created", state: "created" });
    expect(m.repo.row).toMatchObject({ fulfillmentStatus: "packed", paymentStatus: "paid" });
  });

  it("a refusal (404/422...) changes nothing either", async () => {
    const m = mk(row(), async () => { throw new ShipmaxxError("not_found", "x", { status: 404, detail: "AWB not found" }); });
    expect(await cancelShippingNumber(ID, "a", { ...opts, alsoCancelOrder: true }, m.deps)).toMatchObject({ result: "failed" });
    expect(m.repo.row.shipmaxx.awbState).toBe("created");
    expect(m.repo.row.fulfillmentStatus).toBe("packed");
  });

  it("a timeout is never retried: held for a person, alerted, order untouched", async () => {
    const m = mk(row(), async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); });
    const r = await cancelShippingNumber(ID, "a", { ...opts, alsoCancelOrder: true }, m.deps);
    expect(r.result).toBe("review");
    expect(m.fn).toHaveBeenCalledTimes(1);
    expect(m.repo.row.shipmaxx.awbState).toBe("review");
    expect(m.repo.row.fulfillmentStatus).toBe("packed");
    expect(m.repo.row.paymentStatus).toBe("paid");
    expect(alerts).toHaveLength(1);
    expect((await cancelShippingNumber(ID, "a", opts, m.deps)).result).toBe("blocked"); // cannot be pressed again
    expect(m.fn).toHaveBeenCalledTimes(1);
  });

  it("two clicks at once: one call to ShipMaxx", async () => {
    const m = mk(row(), ok);
    const rs = await Promise.all([cancelShippingNumber(ID, "a", opts, m.deps), cancelShippingNumber(ID, "b", opts, m.deps)]);
    expect(m.fn).toHaveBeenCalledTimes(1);
    expect(rs.filter((r) => r.result === "cancelled")).toHaveLength(1);
  });

  it.each([
    ["no shipping number", row({ shipmaxx: { state: "created", orderId: 1 } })],
    ["already cancelled", row({ shipmaxx: { state: "cancelled", orderId: 1, awb: "AWB1234567", awbState: "cancelled" } })],
    ["delivered", row({ fulfillmentStatus: "delivered" })],
    ["return in progress", row({ fulfillmentStatus: "return_requested" })],
  ])("%s: refused, ShipMaxx not called", async (_n, r) => {
    const m = mk(r, ok);
    expect((await cancelShippingNumber(ID, "a", opts, m.deps)).result).toBe("blocked");
    expect(m.fn).not.toHaveBeenCalled();
  });

  it("needs a real reason", async () => {
    const m = mk(row(), ok);
    for (const reason of ["", "  ", "ab"]) expect((await cancelShippingNumber(ID, "a", { reason, alsoCancelOrder: false }, m.deps)).result).toBe("blocked");
    expect(m.fn).not.toHaveBeenCalled();
  });
});

describe("label download", () => {
  const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(300, 65)]);
  it("returns real PDF bytes", async () => {
    const request = vi.fn(async () => ({ status: 200, data: pdf, contentType: "application/pdf" }));
    expect(isPdf(await downloadLabel("AWB1234567", request as any))).toBe(true);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: "/shipping/download-label", query: { awb: "AWB1234567" }, expect: "binary" }));
  });
  it("an HTML page, or bytes that are not a PDF, are refused (the docs warn about HTML with status 200)", async () => {
    for (const [data, contentType] of [[Buffer.from("<html>maintenance</html>".padEnd(300, " ")), "text/html"], [Buffer.from("not a pdf".padEnd(300, "x")), "application/pdf"], [pdf, "text/html"]] as const) {
      await expect(downloadLabel("AWB1234567", (async () => ({ status: 200, data, contentType })) as any)).rejects.toMatchObject({ kind: "bad_response" });
    }
  });
  it("a strange shipping number never reaches ShipMaxx", async () => {
    const request = vi.fn();
    await expect(downloadLabel("a&awb=2", request as any)).rejects.toBeInstanceOf(ShipmaxxError);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("checking a held shipping number", () => {
  type R = { _id: unknown; paymentStatus?: string; fulfillmentStatus: string; shipmaxx?: { orderId?: number; awb?: string; awbState?: AwbState } };
  const make = (o: R) => {
    const state = { o, saved: [] as any[], shipped: [] as string[] };
    const repo: ReviewRepo = {
      async load() { return state.o; },
      async save(_id, patch, h) { if (state.o.shipmaxx?.awbState !== "review") return false; state.o.shipmaxx = { ...state.o.shipmaxx, awbState: patch.awbState, ...(patch.awb ? { awb: patch.awb } : {}) }; state.saved.push({ patch, h }); return true; },
      async markShipped(_id, awb) { state.shipped.push(awb); return true; },
    };
    return { state, repo };
  };
  const creating = (): R => ({ _id: ID, paymentStatus: "paid", fulfillmentStatus: "confirmed", shipmaxx: { orderId: 1042, awbState: "review" } });
  const cancelling = (): R => ({ _id: ID, paymentStatus: "paid", fulfillmentStatus: "packed", shipmaxx: { orderId: 1042, awb: "AWB1234567", awbState: "review" } });
  const theirs = (awb: string | null) => (async () => ({ orderId: 1042, paymentMethod: "prepaid", totalPrice: 1, awb })) as any;

  it("creation check, 'no number': only after ShipMaxx really shows none", async () => {
    const m = make(creating());
    expect(await resolveAwbReview(ID, "a", { outcome: "none" }, { repo: m.repo, fetchOrder: theirs(null), now: () => NOW })).toMatchObject({ ok: true });
    expect(m.state.o.shipmaxx!.awbState).toBe("none");
  });
  it("...refused when ShipMaxx DOES show a number (the admin is pointed to 'found')", async () => {
    const m = make(creating());
    const r = await resolveAwbReview(ID, "a", { outcome: "none" }, { repo: m.repo, fetchOrder: theirs("REAL999999"), now: () => NOW });
    expect(r).toMatchObject({ ok: false });
    expect((r as any).error).toContain("REAL999999");
    expect(m.state.o.shipmaxx!.awbState).toBe("review");
  });
  it("creation check, 'found': attached only if it is exactly what ShipMaxx shows", async () => {
    const wrong = make(creating());
    expect(await resolveAwbReview(ID, "a", { outcome: "found", awb: "TYPO123456" }, { repo: wrong.repo, fetchOrder: theirs("REAL999999"), now: () => NOW })).toMatchObject({ ok: false });
    const right = make(creating());
    expect(await resolveAwbReview(ID, "a", { outcome: "found", awb: "REAL999999" }, { repo: right.repo, fetchOrder: theirs("REAL999999"), now: () => NOW })).toMatchObject({ ok: true });
    expect(right.state.o.shipmaxx).toMatchObject({ awbState: "created", awb: "REAL999999" });
    expect(right.state.shipped).toEqual(["REAL999999"]);
  });
  it("when ShipMaxx cannot be read, nothing is decided", async () => {
    const m = make(creating());
    const r = await resolveAwbReview(ID, "a", { outcome: "none" }, { repo: m.repo, fetchOrder: (async () => { throw new ShipmaxxError("timeout", "slow"); }) as any, now: () => NOW });
    expect(r).toMatchObject({ ok: false });
    expect(m.state.o.shipmaxx!.awbState).toBe("review");
  });
  it("cancellation check: the admin's word is recorded either way", async () => {
    const a = make(cancelling());
    expect(await resolveAwbReview(ID, "a", { outcome: "active" }, { repo: a.repo, now: () => NOW })).toMatchObject({ ok: true });
    expect(a.state.o.shipmaxx!.awbState).toBe("created");
    const b = make(cancelling());
    expect(await resolveAwbReview(ID, "a", { outcome: "cancelled" }, { repo: b.repo, now: () => NOW })).toMatchObject({ ok: true });
    expect(b.state.o.shipmaxx!.awbState).toBe("cancelled");
  });
  it("only a number that is waiting for a check can be resolved; answers must fit the stage", async () => {
    const fine = make({ ...creating(), shipmaxx: { orderId: 1, awbState: "created" } });
    expect(await resolveAwbReview(ID, "a", { outcome: "none" }, { repo: fine.repo, fetchOrder: theirs(null) })).toMatchObject({ ok: false });
    const c = make(cancelling());
    expect(await resolveAwbReview(ID, "a", { outcome: "none" }, { repo: c.repo })).toMatchObject({ ok: false });
    const d = make(creating());
    expect(await resolveAwbReview(ID, "a", { outcome: "cancelled" }, { repo: d.repo, fetchOrder: theirs(null) })).toMatchObject({ ok: false });
  });
});
