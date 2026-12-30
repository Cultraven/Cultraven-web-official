/**
 * An order's shipping number is "in review" when a call to ShipMaxx may or may not have gone through (a timeout while CREATING it, or
 * while CANCELLING it). Nothing is retried automatically. A person looks at ShipMaxx and tells us what is true; we only believe what we
 * can check:
 *   creating, not there  -> ShipMaxx's order is fetched: it must really show NO number (else the admin is pointed to "found")
 *   creating, found      -> ShipMaxx's order is fetched: it must really show THAT number
 *   cancelling, either   -> there is no way to check a cancellation through the API, so the admin's word is recorded with their id
 */
import { connectToDatabase } from "@/lib/db";
import { Order, type AwbState } from "@/lib/models/Order";
import { ShipmaxxError } from "./errors";
import { fetchShipmaxxOrder } from "./orders";
import { createMongoCancelRepo, type CancelRepo } from "./cancel";

export type ResolveInput = { outcome: "none" } | { outcome: "found"; awb: string } | { outcome: "cancelled"; alsoCancelOrder?: boolean; reason?: string } | { outcome: "active" };
export type ResolveOutcome = { ok: true; message: string; orderCancelled?: boolean } | { ok: false; error: string };

export interface ReviewRepo {
  load(id: string): Promise<{ _id: unknown; paymentStatus?: string; fulfillmentStatus: string; shipmaxx?: { orderId?: number; awb?: string; awbState?: AwbState } } | null>;
  save(id: string, patch: { awbState: AwbState; awb?: string; note: string; cancelled?: boolean }, historyNote: string, now: Date): Promise<boolean>;
  markShipped(id: string, awb: string, note: string, now: Date, actor?: string): Promise<boolean>;
}
export interface ReviewDeps { repo?: ReviewRepo; cancelRepo?: CancelRepo; fetchOrder?: typeof fetchShipmaxxOrder; now?: () => Date }

export async function resolveAwbReview(orderId: string, adminId: string, input: ResolveInput, deps: ReviewDeps = {}): Promise<ResolveOutcome> {
  const repo = deps.repo ?? createMongoReviewRepo();
  const now = (deps.now ?? (() => new Date()))();
  const who = ` [admin ${adminId.slice(0, 40)}]`;
  const o = await repo.load(orderId);
  if (!o) return { ok: false, error: "Order not found." };
  const sm = o.shipmaxx;
  if (sm?.awbState !== "review") return { ok: false, error: "This order's shipping number is not waiting for a check." };
  const cancelStage = !!sm.awb;

  if (cancelStage) {
    if (input.outcome === "active") {
      const ok = await repo.save(orderId, { awbState: "created", note: "Checked at ShipMaxx by an admin: the shipping number is still active" }, `Admin checked ShipMaxx: the shipping number is still active${who}`, now);
      return ok ? { ok: true, message: "Marked as still active. You can cancel it again." } : { ok: false, error: "The order changed. Refresh and try again." };
    }
    if (input.outcome === "cancelled") {
      const ok = await repo.save(orderId, { awbState: "cancelled", note: "Checked at ShipMaxx by an admin: the shipping number is cancelled", cancelled: true }, `Admin checked ShipMaxx: the shipping number is cancelled${who}`, now);
      if (!ok) return { ok: false, error: "The order changed. Refresh and try again." };
      let orderCancelled = false;
      if (input.alsoCancelOrder) {
        const reason = (input.reason ?? "Cancelled with the shipping number").trim().slice(0, 200) || "Cancelled with the shipping number";
        orderCancelled = await (deps.cancelRepo ?? createMongoCancelRepo()).cancelOrder(orderId, reason, o.paymentStatus === "paid", reason, now, adminId);
      }
      return { ok: true, message: "Recorded as cancelled.", orderCancelled };
    }
    return { ok: false, error: "For a cancellation check, choose 'cancelled' or 'still active'." };
  }

  // The number was being CREATED.
  if (!sm.orderId) return { ok: false, error: "This order has no ShipMaxx order id." };
  let theirs;
  try { theirs = await (deps.fetchOrder ?? fetchShipmaxxOrder)(sm.orderId); } catch (e) {
    return { ok: false, error: `Could not read the order from ShipMaxx to check (${e instanceof ShipmaxxError ? e.kind : "error"}). Try again in a minute.` };
  }
  if (input.outcome === "none") {
    if (theirs.awb) return { ok: false, error: `ShipMaxx shows the shipping number ${theirs.awb} on this order. Use "found it" instead.` };
    const ok = await repo.save(orderId, { awbState: "none", note: "Checked at ShipMaxx: no shipping number exists" }, `Admin checked ShipMaxx: no shipping number exists, so shipping can be tried again${who}`, now);
    return ok ? { ok: true, message: "Confirmed: no number exists at ShipMaxx. You can approve shipping again." } : { ok: false, error: "The order changed. Refresh and try again." };
  }
  if (input.outcome === "found") {
    const awb = input.awb.trim();
    if (!theirs.awb || theirs.awb !== awb) return { ok: false, error: theirs.awb ? `ShipMaxx shows ${theirs.awb} on this order, not ${awb}.` : "ShipMaxx shows no shipping number on this order yet." };
    const ok = await repo.save(orderId, { awbState: "created", awb, note: "Attached by an admin after checking ShipMaxx" }, `Admin attached the shipping number ${awb} after checking ShipMaxx${who}`, now);
    if (!ok) return { ok: false, error: "The order changed. Refresh and try again." };
    await repo.markShipped(orderId, awb, "Packed and ready for pickup by the courier", now, adminId);
    return { ok: true, message: `Attached the shipping number ${awb}.` };
  }
  return { ok: false, error: "For a creation check, choose 'no number exists' or 'found it'." };
}

export function createMongoReviewRepo(): ReviewRepo {
  return {
    async load(id) { await connectToDatabase(); return ((await Order.findById(id).select("paymentStatus fulfillmentStatus shipmaxx").lean()) as any) ?? null; },
    async save(id, patch, historyNote, now) {
      await connectToDatabase();
      const $set: Record<string, unknown> = { "shipmaxx.awbState": patch.awbState, "shipmaxx.awbNote": patch.note.slice(0, 300), "shipmaxx.updatedAt": now };
      if (patch.awb) { $set["shipmaxx.awb"] = patch.awb; $set["shipmaxx.awbCreatedAt"] = now; }
      if (patch.cancelled) { $set["shipmaxx.state"] = "cancelled"; $set["shipmaxx.awbCancelledAt"] = now; }
      const r = await Order.updateOne({ _id: id, "shipmaxx.awbState": "review" }, { $set, $push: { statusHistory: { status: `shipmaxx_awb_${patch.awbState}`, note: historyNote.slice(0, 300), at: now, by: "admin" } } });
      return r.modifiedCount === 1;
    },
    async markShipped(id, awb, note, now, actor) {
      await connectToDatabase();
      const moved = await Order.updateOne({ _id: id, fulfillmentStatus: { $in: ["processing", "confirmed"] } }, { $set: { trackingNumber: awb, fulfillmentStatus: "packed" }, $push: { statusHistory: { status: "packed", note: note.slice(0, 300), at: now, by: "admin", ...(actor ? { actor: actor.slice(0, 60) } : {}) } } });
      if (moved.modifiedCount === 1) return true;
      await Order.updateOne({ _id: id }, { $set: { trackingNumber: awb } });
      return false;
    },
  };
}
