/**
 * Cancelling a shipping number (AWB): POST /shipping/cancel-shipment (from the docs). ShipMaxx then marks its order Cancelled, refunds the
 * shipping charge to OUR wallet and notifies the customer. Rules (SHIPMAXX_SECURITY_RULES.md, section 8):
 *   - cancel at ShipMaxx FIRST; only a clear success:true counts. HTTP 200 with success:false means it FAILED: nothing is cancelled,
 *     nothing is restocked, no refund is started
 *   - a timeout / dropped connection / 5xx is never retried and never guessed: the number is held ("review") for an admin to check at ShipMaxx
 *   - only an admin, one order at a time, with a reason, recorded with the admin's id
 *   - the customer's money refund is NOT done here: the order simply moves to "refund pending" (as before) for the existing refund routine
 */
import { z } from "zod";
import { connectToDatabase } from "@/lib/db";
import { Order, type AwbState } from "@/lib/models/Order";
import { ShipmaxxError, maskPii } from "./errors";
import { alertAdmins, shipmaxx } from "./index";

const Answer = z.object({ success: z.boolean(), message: z.string().nullable().optional() });

export async function cancelShipment(awb: string, reason: string, request: typeof shipmaxx.request = shipmaxx.request): Promise<{ cancelled: boolean; message: string }> {
  if (!/^[A-Za-z0-9\-_/]{4,60}$/.test(awb)) throw new ShipmaxxError("config", "Internal error: invalid shipping number");
  const r = await request({ method: "POST", path: "/shipping/cancel-shipment", kind: "write", json: { awb, cancellation_reason: reason.slice(0, 200) } });
  const p = Answer.safeParse(r.data);
  // An answer that is not clearly success/failure may still have cancelled it: unknown, never "failed".
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx's answer to the cancellation was unclear.", { status: r.status, outcomeUnknown: true });
  return { cancelled: p.data.success === true, message: maskPii(p.data.message ?? "", 200) };
}

export interface CancelOrder {
  _id: unknown;
  paymentStatus?: string;
  fulfillmentStatus: string;
  shipmaxx?: { state?: string; orderId?: number; awb?: string; awbState?: AwbState; orderNumber?: string };
}

export type CancelOutcome =
  | { result: "cancelled"; orderCancelled: boolean; refundPending: boolean }
  | { result: "blocked"; reason: string }
  | { result: "failed"; reason: string }
  | { result: "review"; reason: string };

export interface CancelRepo {
  load(id: string): Promise<CancelOrder | null>;
  /** Atomic: created -> cancelling (only while the order has not been delivered/returned). null = not claimed. */
  claim(id: string, now: Date): Promise<CancelOrder | null>;
  save(id: string, expect: AwbState, patch: { awbState: AwbState; note: string; cancelled?: { reason: string } }, history: { note: string }, now: Date): Promise<boolean>;
  /** Cancels the ORDER too (status, reason, "refund pending" when paid). false = it was not in a cancellable state. */
  cancelOrder(id: string, reason: string, wasPaid: boolean, historyNote: string, now: Date, actor?: string): Promise<boolean>;
}

export interface CancelDeps { repo?: CancelRepo; now?: () => Date; cancel?: typeof cancelShipment; alert?: (kind: string, text: string) => Promise<void> }

export const NO_CANCEL_STATUSES: readonly string[] = ["delivered", "return_requested", "returned", "cancelled", "rto"];

export async function cancelShippingNumber(orderId: string, adminId: string, opts: { reason: string; alsoCancelOrder: boolean }, deps: CancelDeps = {}): Promise<CancelOutcome> {
  const repo = deps.repo ?? createMongoCancelRepo();
  const now = deps.now ?? (() => new Date());
  const alert = deps.alert ?? alertAdmins;
  const who = ` [admin ${adminId.slice(0, 40)}]`;
  const reason = opts.reason.trim().slice(0, 200);
  if (reason.length < 3) return { result: "blocked", reason: "Please write the reason for cancelling." };

  const cur = await repo.load(orderId);
  if (!cur) return { result: "blocked", reason: "Order not found." };
  if (!cur.shipmaxx?.awb || cur.shipmaxx.awbState !== "created") return { result: "blocked", reason: cur.shipmaxx?.awbState === "cancelled" ? "This shipping number is already cancelled." : "There is no active shipping number to cancel on this order (or it is being handled right now)." };
  if (NO_CANCEL_STATUSES.includes(cur.fulfillmentStatus)) return { result: "blocked", reason: `An order that is "${cur.fulfillmentStatus.replace(/_/g, " ")}" can't have its shipping number cancelled.` };

  const order = await repo.claim(orderId, now());
  if (!order) return { result: "blocked", reason: "Someone else is changing this shipping number right now, or the order just changed. Refresh and look again." };
  const awb = order.shipmaxx!.awb!;
  const label = order.shipmaxx?.orderNumber ?? orderId;

  let res: { cancelled: boolean; message: string };
  try {
    res = await (deps.cancel ?? cancelShipment)(awb, reason);
  } catch (e) {
    if (e instanceof ShipmaxxError && e.outcomeUnknown) {
      const t = `ShipMaxx did not confirm the cancellation (${e.kind}). It may or may not be cancelled: check ShipMaxx before doing anything else.`;
      await repo.save(orderId, "cancelling", { awbState: "review", note: t }, { note: t + who }, now());
      await alert(`awb-cancel-review-${orderId}`, `Order ${label}: ${t}`);
      return { result: "review", reason: t };
    }
    const t = e instanceof ShipmaxxError ? `ShipMaxx refused the cancellation (${e.kind}${e.status ? ` ${e.status}` : ""}): ${e.detail || e.message}` : "Unexpected error while cancelling";
    await repo.save(orderId, "cancelling", { awbState: "created", note: maskPii(t, 280) }, { note: maskPii(`Cancellation did not happen: ${t}`, 280) + who }, now());
    return { result: "failed", reason: `${maskPii(t, 280)} Nothing was cancelled, restocked or refunded.` };
  }

  if (!res.cancelled) {
    // HTTP 200 with success:false: ShipMaxx did NOT cancel it (for example "shipment already in transit").
    const t = `ShipMaxx could not cancel it${res.message ? `: ${res.message}` : ""}`;
    await repo.save(orderId, "cancelling", { awbState: "created", note: maskPii(t, 280) }, { note: maskPii(`Cancellation did not happen: ${t}`, 280) + who }, now());
    return { result: "failed", reason: `${t}. The shipping number is still active. Nothing was cancelled, restocked or refunded.` };
  }

  await repo.save(orderId, "cancelling", { awbState: "cancelled", note: "Shipping number cancelled at ShipMaxx", cancelled: { reason } }, { note: `Shipping number ${awb} cancelled at ShipMaxx: ${reason}${who}` }, now());

  let orderCancelled = false;
  const wasPaid = order.paymentStatus === "paid";
  if (opts.alsoCancelOrder) orderCancelled = await repo.cancelOrder(orderId, reason, wasPaid, reason, now(), adminId);
  return { result: "cancelled", orderCancelled, refundPending: orderCancelled && wasPaid };
}

export function createMongoCancelRepo(): CancelRepo {
  return {
    async load(id) { await connectToDatabase(); return ((await Order.findById(id).lean()) as any) ?? null; },
    async claim(id, now) {
      await connectToDatabase();
      const doc = await Order.findOneAndUpdate(
        { _id: id, "shipmaxx.awbState": "created", fulfillmentStatus: { $nin: [...NO_CANCEL_STATUSES] } },
        { $set: { "shipmaxx.awbState": "cancelling", "shipmaxx.updatedAt": now } },
        { new: true }
      ).lean();
      return (doc as any) ?? null;
    },
    async save(id, expect, patch, history, now) {
      await connectToDatabase();
      const $set: Record<string, unknown> = { "shipmaxx.awbState": patch.awbState, "shipmaxx.awbNote": patch.note.slice(0, 300), "shipmaxx.updatedAt": now };
      if (patch.cancelled) { $set["shipmaxx.state"] = "cancelled"; $set["shipmaxx.awbCancelledAt"] = now; $set["shipmaxx.awbCancelReason"] = patch.cancelled.reason; }
      const r = await Order.updateOne({ _id: id, "shipmaxx.awbState": expect }, { $set, $push: { statusHistory: { status: `shipmaxx_awb_${patch.awbState}`, note: history.note.slice(0, 300), at: now, by: "admin" } } });
      return r.modifiedCount === 1;
    },
    async cancelOrder(id, reason, wasPaid, historyNote, now, actor) {
      await connectToDatabase();
      const r = await Order.updateOne(
        { _id: id, fulfillmentStatus: { $nin: [...NO_CANCEL_STATUSES] }, paymentStatus: wasPaid ? "paid" : { $ne: "paid" } },
        { $set: { fulfillmentStatus: "cancelled", cancelledAt: now, cancelReason: reason.slice(0, 300), ...(wasPaid ? { paymentStatus: "refund_pending" } : {}) }, $push: { statusHistory: { status: "cancelled", note: historyNote.slice(0, 300), at: now, by: "admin", ...(actor ? { actor: actor.slice(0, 60) } : {}) } } }
      );
      return r.modifiedCount === 1;
    },
  };
}

