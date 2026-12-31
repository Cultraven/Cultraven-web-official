/**
 * "Approve and ship": creates the AWB (shipping number + label) for ONE order, when an admin presses the button. This spends money
 * from the ShipMaxx wallet, so (SHIPMAXX_SECURITY_RULES.md, section 7):
 *   - only an admin, one order at a time; there is no automatic shipping (AUTO_CREATE_AWB stays off)
 *   - only an order that is confirmed, checked against ShipMaxx's copy, not cancelled, with no AWB yet
 *   - an atomic claim in the database: two clicks or two admins cannot create two AWBs
 *   - a daily AWB limit (emergency brake); the slot is given back whenever the AWB was definitely NOT created
 *   - right before spending: ShipMaxx's copy is fetched again (total + payment type must still match) and the route is re-checked
 *   - the AWB counts as created only on success:true WITH an awb
 *   - a timeout / dropped connection / 5xx is NEVER retried: we look the order up at ShipMaxx, and if still unsure the order is held
 *   - wallet too low: nothing is charged, the admins are alerted
 */
import { connectToDatabase } from "@/lib/db";
import { Order, type AwbState } from "@/lib/models/Order";
import { quoteDelivery } from "./serviceability";
import { ShipmaxxError, maskPii } from "./errors";
import { alertAdmins } from "./index";
import { createMongoStore } from "./state-store";
import { LIMITS } from "./limits";
import { compareWithOurs, fetchShipmaxxOrder, paymentTypeOf, type SourceOrder } from "./orders";
import { createShipment, type CreatedShipment } from "./shipments";

export interface ShipOrder extends SourceOrder {
  paymentStatus?: string;
  codVerifiedAt?: Date | null;
  fulfillmentStatus: string;
  cancelRequestedAt?: Date | null;
  shipmaxx?: { state?: string; orderId?: number; verifiedAt?: Date | null; awbState?: AwbState; awb?: string; orderNumber?: string };
}

export type ShipOutcome =
  | { result: "created"; awb: string; courier: string; moved: boolean; adopted?: boolean }
  | { result: "blocked"; reason: string }
  | { result: "review"; reason: string }
  | { result: "failed"; reason: string };

export interface ShipRepo {
  load(id: string): Promise<ShipOrder | null>;
  /** Atomic: only a ready order (see shipBlocker) with awbState none/failed becomes "creating". null = not claimed. */
  claim(id: string, now: Date, adminId: string): Promise<ShipOrder | null>;
  save(id: string, expect: AwbState, patch: { awbState: AwbState; awb?: string; courier?: string; labelUrl?: string | null; note?: string; orderReview?: string }, history: { note: string }, now: Date): Promise<boolean>;
  /** After a real AWB: processing/confirmed -> packed, tracking details stored. true = the status moved (the customer should be emailed). */
  markShipped(id: string, awb: string, courier: string, note: string, now: Date, actor?: string): Promise<boolean>;
}

export interface ShipDeps {
  repo?: ShipRepo;
  now?: () => Date;
  limit?: { take(day: string, max: number): Promise<boolean>; giveBack(day: string): Promise<void> };
  fetchOrder?: typeof fetchShipmaxxOrder;
  quote?: typeof quoteDelivery;
  create?: typeof createShipment;
  alert?: (kind: string, text: string) => Promise<void>;
  maxPerDay?: () => number;
}

export const SHIPPABLE_STATUSES = ["processing", "confirmed", "packed"] as const;

/** The first reason this order may NOT be shipped now, or null. Pure; the claim enforces the same rules atomically. */
export function shipBlocker(o: ShipOrder): string | null {
  const confirmed = (o.paymentMethod === "razorpay" && o.paymentStatus === "paid") || (o.paymentMethod === "cod" && !!o.codVerifiedAt);
  if (!confirmed) return o.paymentMethod === "cod" ? "This Cash on Delivery order was not confirmed with the emailed code." : "This order is not paid yet.";
  if (!(SHIPPABLE_STATUSES as readonly string[]).includes(o.fulfillmentStatus)) return `An order that is "${o.fulfillmentStatus.replace(/_/g, " ")}" can't be shipped.`;
  if (o.cancelRequestedAt) return "The customer has asked to cancel this order. Deal with that first.";
  const sm = o.shipmaxx;
  if (sm?.state === "cancelled" || sm?.awbState === "cancelled") return "This order's shipping number was cancelled at ShipMaxx. Decide with the customer: cancel the order, or contact support.";
  if (!sm || sm.state !== "created" || !sm.orderId) return "The order is not at ShipMaxx yet. Send it there first.";
  if (!sm.verifiedAt) return "ShipMaxx's copy of this order has not been checked against ours yet.";
  if (sm.awbState === "creating") return "A shipping number is already being created for this order.";
  if (sm.awbState === "cancelling") return "The shipping number is being cancelled.";
  if (sm.awbState === "created" || sm.awb) return `This order already has a shipping number (${sm.awb ?? "created"}).`;
  if (sm.awbState === "review") return "The last attempt to create the shipping number needs a person to check ShipMaxx first.";
  return null;
}

export const istDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(d);

const walletProblem = (e: ShipmaxxError) => e.kind === "business" && /wallet|balance/i.test(`${e.detail ?? ""} ${e.message}`);

export async function approveAndShip(orderId: string, adminId: string, deps: ShipDeps = {}): Promise<ShipOutcome> {
  const repo = deps.repo ?? createMongoShipRepo();
  const now = deps.now ?? (() => new Date());
  const alert = deps.alert ?? alertAdmins;
  const limit = deps.limit ?? { take: (d, m) => storeLimit().take(d, m), giveBack: (d) => storeLimit().giveBack(d) };
  const who = ` [admin ${adminId.slice(0, 40)}]`;

  const current = await repo.load(orderId);
  if (!current) return { result: "blocked", reason: "Order not found." };
  const early = shipBlocker(current);
  if (early) return { result: "blocked", reason: early };

  // 1. Take the order (atomic) and today's AWB slot.
  const order = await repo.claim(orderId, now(), adminId);
  if (!order) return { result: "blocked", reason: "Someone else is shipping this order right now, or it just changed. Refresh and look again." };
  const smId = order.shipmaxx!.orderId!;
  const orderLabel = order.shipmaxx?.orderNumber ?? orderId;
  const day = istDay(now());
  const release = async (note: string, giveSlot: boolean, orderReview?: string) => {
    if (giveSlot) await limit.giveBack(day).catch(() => undefined);
    await repo.save(orderId, "creating", { awbState: "none", note: maskPii(note, 280), ...(orderReview ? { orderReview } : {}) }, { note: maskPii(note, 280) + who }, now());
  };
  if (!(await limit.take(day, (deps.maxPerDay ?? LIMITS.maxAwbPerDay)()))) {
    await release(`Daily shipping-number limit reached (${(deps.maxPerDay ?? LIMITS.maxAwbPerDay)()}).`, false);
    await alert(`awb-limit-${day}`, `The daily limit of shipping numbers (${LIMITS.maxAwbPerDay()}) was reached. No more can be created today unless you raise MAX_AWB_PER_DAY.`);
    return { result: "blocked", reason: `Today's limit of ${(deps.maxPerDay ?? LIMITS.maxAwbPerDay)()} shipping numbers is used up. Try again tomorrow, or raise MAX_AWB_PER_DAY.` };
  }

  // 2. Look at ShipMaxx again, right before spending money.
  try {
    const theirs = await (deps.fetchOrder ?? fetchShipmaxxOrder)(smId);
    if (theirs.awb) {
      // ShipMaxx already has a shipment for this order (e.g. an earlier attempt that we never heard back from): keep it, do not create another.
      return await adopt(theirs.awb, "ShipMaxx already had a shipping number for this order; it was attached (nothing new was created or charged).");
    }
    const diff = compareWithOurs(order, theirs, smId);
    if (diff) {
      await release(`ShipMaxx's copy no longer matches ours: ${diff}`, true, `ShipMaxx's copy no longer matches ours: ${diff}`);
      return { result: "blocked", reason: `ShipMaxx's copy of the order no longer matches ours (${diff}). Do not ship until it is fixed.` };
    }
  } catch (e) {
    await release("Could not check the order at ShipMaxx right now. Nothing was charged.", true);
    return { result: "blocked", reason: `Could not check the order at ShipMaxx right now (${e instanceof ShipmaxxError ? e.kind : "error"}). Nothing was charged. Try again in a minute.` };
  }

  // 3. Can a courier still reach this pincode (for this payment type)?
  const goods = Math.max(0, order.items.reduce((n, i) => n + i.pricePaise * i.quantity, 0) - (order.discountPaise ?? 0));
  const q = await (deps.quote ?? quoteDelivery)({ pincode: order.deliveryAddress.pincode, pieces: order.items.reduce((n, i) => n + i.quantity, 0), paymentType: paymentTypeOf(order), valuePaise: goods });
  if (q.status === "not_serviceable") {
    await release(`No courier reaches pincode ${order.deliveryAddress.pincode} for ${paymentTypeOf(order)} now.`, true);
    return { result: "blocked", reason: `No courier reaches pincode ${order.deliveryAddress.pincode} for ${paymentTypeOf(order) === "cod" ? "Cash on Delivery" : "prepaid"} orders right now. Contact the customer or cancel the order.` };
  }

  // 4. Create the shipping number. ONE attempt.
  let made: CreatedShipment;
  try {
    made = await (deps.create ?? createShipment)(smId);
  } catch (e) {
    if (!(e instanceof ShipmaxxError)) {
      await release("Unexpected error before ShipMaxx answered.", true);
      return { result: "failed", reason: "Something unexpected went wrong. Nothing was charged. Try again." };
    }
    if (e.kind === "conflict") {
      // "Order already has an active shipment": find it, do not create anything new.
      try {
        const theirs = await (deps.fetchOrder ?? fetchShipmaxxOrder)(smId);
        if (theirs.awb) return await adopt(theirs.awb, "ShipMaxx said the order already had a shipment; it was attached.");
      } catch { /* fall through to review */ }
      await hold("ShipMaxx says the order already has a shipment, but we could not read its number.", true);
      return { result: "review", reason: "ShipMaxx says this order already has a shipment, but its number could not be read. Check ShipMaxx." };
    }
    if (e.outcomeUnknown) {
      // The call may have gone through. Look before doing anything else.
      try {
        const theirs = await (deps.fetchOrder ?? fetchShipmaxxOrder)(smId);
        if (theirs.awb) return await adopt(theirs.awb, "The answer from ShipMaxx was lost, but the shipping number exists; it was attached.");
      } catch { /* still unsure */ }
      await hold(`ShipMaxx did not confirm (${e.kind}). The shipping number may or may not exist: check ShipMaxx for this order before doing anything.`, true);
      return { result: "review", reason: `ShipMaxx did not confirm whether the shipping number was created (${e.kind}). It may have been, and the wallet may have been charged. Check ShipMaxx before trying again.` };
    }
    if (walletProblem(e)) {
      await release(`ShipMaxx wallet too low. ${e.detail ?? ""}`, true);
      await alert("wallet-low", `A shipping number could not be created because the ShipMaxx wallet is too low. ${e.detail ?? ""} Please top up the wallet.`);
      return { result: "failed", reason: `The ShipMaxx wallet is too low. ${e.detail ?? ""} Top up the wallet and try again. Nothing was charged.` };
    }
    await release(`ShipMaxx refused (${e.kind}${e.status ? ` ${e.status}` : ""}): ${e.detail || e.message}`, true);
    if (e.kind === "forbidden" || e.kind === "auth") await alert(`awb-${e.kind}`, `ShipMaxx refused to create a shipping number (${e.kind}). ${e.detail ?? ""} This usually means KYC is not approved or the login is wrong.`);
    return { result: "failed", reason: `ShipMaxx refused: ${e.detail || e.message} Nothing was charged.` };
  }

  // 5. Success: remember it.
  const saved = await repo.save(orderId, "creating", { awbState: "created", awb: made.awb, courier: made.courier, labelUrl: made.labelUrl, note: "Shipping number created" }, { note: `Shipping number ${made.awb} created${made.courier ? ` (${made.courier})` : ""}${who}` }, now());
  if (!saved) console.error("[shipmaxx] AWB created but the order changed while saving:", orderId, made.awb);
  const moved = await repo.markShipped(orderId, made.awb, made.courier, "Packed and ready for pickup by the courier", now(), adminId);
  return { result: "created", awb: made.awb, courier: made.courier, moved };

  async function adopt(awb: string, text: string): Promise<ShipOutcome> {
    await limit.giveBack(day).catch(() => undefined); // nothing new was created
    await repo.save(orderId, "creating", { awbState: "created", awb, note: text }, { note: `${text}${who}` }, now());
    const moved = await repo.markShipped(orderId, awb, "", "Packed and ready for pickup by the courier", now(), adminId);
    return { result: "created", awb, courier: "", moved, adopted: true };
  }
  async function hold(text: string, keepSlot: boolean) {
    void keepSlot; // the AWB may exist: the day's slot stays used
    await repo.save(orderId, "creating", { awbState: "review", note: maskPii(text, 280) }, { note: maskPii(text, 280) + who }, now());
    await alert(`awb-review-${orderId}`, `Order ${orderLabel} needs a person: ${text}`);
  }
}

// ── Database parts ─────────────────────────────────────────────────────────────

let _limit: { take(day: string, max: number): Promise<boolean>; giveBack(day: string): Promise<void> } | undefined;
function storeLimit() {
  if (!_limit) {
    const s = createMongoStore();
    _limit = { take: (d, m) => s.takeDailyAwb(d, m), giveBack: (d) => s.giveBackDailyAwb(d) };
  }
  return _limit;
}

export function createMongoShipRepo(): ShipRepo {
  return {
    async load(id) { await connectToDatabase(); return ((await Order.findById(id).lean()) as any) ?? null; },
    async claim(id, now, adminId) {
      await connectToDatabase();
      const doc = await Order.findOneAndUpdate(
        {
          _id: id,
          fulfillmentStatus: { $in: [...SHIPPABLE_STATUSES] },
          cancelRequestedAt: null,
          "shipmaxx.state": "created",
          "shipmaxx.orderId": { $gt: 0 },
          "shipmaxx.verifiedAt": { $ne: null },
          $and: [
            { $or: [{ "shipmaxx.awbState": { $exists: false } }, { "shipmaxx.awbState": { $in: ["none", "failed"] } }] },
            { $or: [{ "shipmaxx.awb": { $exists: false } }, { "shipmaxx.awb": "" }] },
            { $or: [{ paymentMethod: "razorpay", paymentStatus: "paid" }, { paymentMethod: "cod", codVerifiedAt: { $ne: null } }] },
          ],
        },
        { $set: { "shipmaxx.awbState": "creating", "shipmaxx.awbClaimedAt": now, "shipmaxx.awbApprovedBy": adminId.slice(0, 60), "shipmaxx.updatedAt": now } },
        { new: true }
      ).lean();
      return (doc as any) ?? null;
    },
    async save(id, expect, patch, history, now) {
      await connectToDatabase();
      const $set: Record<string, unknown> = { "shipmaxx.awbState": patch.awbState, "shipmaxx.updatedAt": now };
      if (patch.awb !== undefined) $set["shipmaxx.awb"] = patch.awb;
      if (patch.courier !== undefined) $set["shipmaxx.awbCourier"] = patch.courier;
      if (patch.labelUrl) $set["shipmaxx.labelUrl"] = patch.labelUrl;
      if (patch.note !== undefined) $set["shipmaxx.awbNote"] = patch.note;
      if (patch.awbState === "created") $set["shipmaxx.awbCreatedAt"] = now;
      if (patch.orderReview) { $set["shipmaxx.state"] = "review"; $set["shipmaxx.note"] = patch.orderReview.slice(0, 280); $set["shipmaxx.verifiedAt"] = null; }
      const r = await Order.updateOne({ _id: id, "shipmaxx.awbState": expect }, { $set, $push: { statusHistory: { status: `shipmaxx_awb_${patch.awbState}`, note: history.note.slice(0, 300), at: now, by: "admin" } } });
      return r.modifiedCount === 1;
    },
    async markShipped(id, awb, courier, note, now, actor) {
      await connectToDatabase();
      const base: Record<string, unknown> = { trackingNumber: awb, ...(courier ? { courierName: courier } : {}) };
      const moved = await Order.updateOne({ _id: id, fulfillmentStatus: { $in: ["processing", "confirmed"] } }, { $set: { ...base, fulfillmentStatus: "packed" }, $push: { statusHistory: { status: "packed", note: note.slice(0, 300), at: now, by: "admin", ...(actor ? { actor: actor.slice(0, 60) } : {}) } } });
      if (moved.modifiedCount === 1) return true;
      await Order.updateOne({ _id: id }, { $set: base }); // already packed: just store the tracking details
      return false;
    },
  };
}
