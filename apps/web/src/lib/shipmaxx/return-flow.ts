/**
 * Return pickups for customer return requests (rules, section 10). Everything needs an admin's click:
 *   1. "Approve return pickup": creates the RETURN ORDER at ShipMaxx (no money spent). Only for a delivered order the customer asked
 *      to return; value taken from the saved order; at most Rs 50,000 and one active return per order (both ShipMaxx rules).
 *   2. "Create return shipment": assigns a courier and SPENDS WALLET MONEY. Needs a carrier id, and stays OFF until the owner
 *      switches SHIPMAXX_RETURN_SHIP=on (the docs do not say where the carrier id comes from; see the Step 7 report).
 *   3. "Check return courier": reads the return tracking.
 * The customer's refund is NOT started here: it follows the existing admin routine once the returned item has been received and checked.
 * Timeouts are never retried; the documented filter GET /returns?original_order_id=... is used to find out what really happened.
 */
import { connectToDatabase } from "@/lib/db";
import { Order, type ReturnState } from "@/lib/models/Order";
import { ShipmaxxError, maskPii } from "./errors";
import { alertAdmins } from "./index";
import { getChannelId, getPickupAddressId } from "./config";
import { getPackageSize, type PackageSize } from "./orders";
import { buildReturnPayload, createReturn, findReturnsFor, getReturn, returnBlocker, shipReturn, trackReturn, type ReturnSource } from "./returns";
import { ITEM_WEIGHT_KG } from "@/lib/shipping";

export interface ReturnOrder extends ReturnSource { fulfillmentStatus: string; shipmaxxReturn?: { state?: ReturnState; returnOrderId?: number; awb?: string } }

export type ReturnOutcome = { result: "ok"; message: string } | { result: "blocked" | "failed" | "review"; reason: string };

export interface ReturnRepo {
  load(id: string): Promise<ReturnOrder | null>;
  /** Atomic: moves the return from one of `from` to `to` only for an order that is still return_requested. null = not claimed. */
  claim(id: string, from: ReturnState[], to: ReturnState, now: Date, adminId: string): Promise<ReturnOrder | null>;
  save(id: string, expect: ReturnState, patch: { state: ReturnState; returnOrderId?: number; awb?: string; courier?: string; note?: string; trackingStatus?: string }, history: string, now: Date, actor: string): Promise<boolean>;
}
export interface ReturnDeps {
  repo?: ReturnRepo; now?: () => Date; alert?: (k: string, t: string) => Promise<void>;
  ids?: () => { warehouseId: number; channelId: number }; pkg?: () => PackageSize;
  create?: typeof createReturn; get?: typeof getReturn; find?: typeof findReturnsFor; ship?: typeof shipReturn; track?: typeof trackReturn;
  shipEnabled?: () => boolean;
}
const shipOn = () => process.env.SHIPMAXX_RETURN_SHIP === "on";
const note = (s: string) => maskPii(s, 280);

export async function approveReturnPickup(orderId: string, adminId: string, deps: ReturnDeps = {}): Promise<ReturnOutcome> {
  const repo = deps.repo ?? createMongoReturnRepo();
  const now = deps.now ?? (() => new Date());
  const alert = deps.alert ?? alertAdmins;
  const cur = await repo.load(orderId);
  if (!cur) return { result: "blocked", reason: "Order not found." };
  const why = returnBlocker(cur);
  if (why) return { result: "blocked", reason: why };
  const order = await repo.claim(orderId, ["none", "failed"], "creating", now(), adminId);
  if (!order) return { result: "blocked", reason: "Someone else is handling this return, or it just changed. Refresh and look again." };
  const finish = (patch: Parameters<ReturnRepo["save"]>[2], text: string) => repo.save(orderId, "creating", patch, text, now(), adminId);
  const sm = order.shipmaxx!.orderId!;

  let payload: ReturnType<typeof buildReturnPayload>;
  try {
    payload = buildReturnPayload(order, (deps.ids ?? (() => ({ warehouseId: getPickupAddressId(), channelId: getChannelId() })))(), (deps.pkg ?? getPackageSize)());
  } catch (e) {
    const t = e instanceof ShipmaxxError ? e.message : "Could not prepare the return";
    await finish({ state: "failed", note: note(t) }, note(t));
    return { result: "failed", reason: note(t) };
  }

  const adopt = async (id: number, awb: string | null, text: string): Promise<ReturnOutcome> => {
    await finish({ state: awb ? "shipped" : "created", returnOrderId: id, ...(awb ? { awb } : {}), note: text }, text);
    return { result: "ok", message: text };
  };
  try {
    const { returnOrderId } = await (deps.create ?? createReturn)(payload);
    // Remember ShipMaxx's id first, then check the return it made is really ours.
    await finish({ state: "created", returnOrderId, note: "Return order created at ShipMaxx; checking it" }, `ShipMaxx return order ${returnOrderId} created`);
    try {
      const rec = await (deps.get ?? getReturn)(returnOrderId);
      if (rec.originalOrderId !== null && rec.originalOrderId !== sm) {
        const t = `ShipMaxx's return belongs to order ${rec.originalOrderId}, not ours (${sm}). Check ShipMaxx.`;
        await repo.save(orderId, "created", { state: "review", returnOrderId, note: note(t) }, note(t), now(), adminId);
        await alert(`return-review-${orderId}`, `Return for order ${orderId}: ${t}`);
        return { result: "review", reason: t };
      }
    } catch { /* created; the check can be repeated by "Check the return" */ }
    return { result: "ok", message: `Return order ${returnOrderId} created at ShipMaxx. Next: create the return shipment (charges your wallet).` };
  } catch (e) {
    if (e instanceof ShipmaxxError && (e.outcomeUnknown || e.kind === "conflict")) {
      // Did it go through? Ask ShipMaxx using the documented filter before doing anything else.
      try {
        const found = (await (deps.find ?? findReturnsFor)(sm))[0];
        if (found) return await adopt(found.returnOrderId, found.awb, "ShipMaxx already had a return order for this order; it was attached (nothing new was created).");
      } catch { /* still unsure */ }
      const t = `ShipMaxx did not confirm the return order (${e.kind}). It may or may not exist: check ShipMaxx, then press "Check the return".`;
      await finish({ state: "review", note: note(t) }, note(t));
      await alert(`return-review-${orderId}`, `Return for order ${orderId}: ${t}`);
      return { result: "review", reason: t };
    }
    const t = e instanceof ShipmaxxError ? `ShipMaxx refused the return (${e.kind}${e.status ? ` ${e.status}` : ""}): ${e.detail || e.message}` : "Unexpected error while creating the return";
    await finish({ state: "failed", note: note(t) }, note(t));
    return { result: "failed", reason: `${note(t)} Nothing was charged.` };
  }
}

export async function shipReturnPickup(orderId: string, adminId: string, input: { carrierVariantId: number }, deps: ReturnDeps = {}): Promise<ReturnOutcome> {
  const repo = deps.repo ?? createMongoReturnRepo();
  const now = deps.now ?? (() => new Date());
  const alert = deps.alert ?? alertAdmins;
  if (!(deps.shipEnabled ?? shipOn)()) return { result: "blocked", reason: "Creating return shipments is switched off (SHIPMAXX_RETURN_SHIP). The carrier id has to be confirmed with ShipMaxx support first." };
  if (!Number.isInteger(input.carrierVariantId) || input.carrierVariantId <= 0) return { result: "blocked", reason: "Enter the carrier id." };
  const cur = await repo.load(orderId);
  if (!cur) return { result: "blocked", reason: "Order not found." };
  if (cur.fulfillmentStatus !== "return_requested" || cur.shipmaxxReturn?.state !== "created" || !cur.shipmaxxReturn.returnOrderId) return { result: "blocked", reason: "The return order must be created first (and no shipment made yet)." };
  const order = await repo.claim(orderId, ["created"], "shipping", now(), adminId);
  if (!order) return { result: "blocked", reason: "Someone else is handling this return, or it just changed. Refresh and look again." };
  const rid = order.shipmaxxReturn!.returnOrderId!;
  const back = (t: string) => repo.save(orderId, "shipping", { state: "created", note: note(t) }, note(t), now(), adminId);

  let pkg: PackageSize;
  try { pkg = (deps.pkg ?? getPackageSize)(); } catch (e) { const t = e instanceof ShipmaxxError ? e.message : "Parcel size missing"; await back(t); return { result: "failed", reason: t }; }
  const pieces = order.items.reduce((n, i) => n + i.quantity, 0);
  try {
    const r = await (deps.ship ?? shipReturn)(rid, { carrierVariantId: input.carrierVariantId, weight: Math.round(pieces * ITEM_WEIGHT_KG * 1000) / 1000, length: pkg.lengthCm, breadth: pkg.widthCm, height: Math.round(Math.max(1, pkg.heightCmPerPiece * pieces) * 100) / 100 });
    await repo.save(orderId, "shipping", { state: "shipped", awb: r.awb, courier: r.courier, note: "Return pickup booked" }, `Return shipment ${r.awb} created${r.courier ? ` (${r.courier})` : ""}`, now(), adminId);
    return { result: "ok", message: `Return pickup booked: ${r.awb}${r.courier ? ` with ${r.courier}` : ""}. Your wallet was charged.` };
  } catch (e) {
    if (e instanceof ShipmaxxError && e.outcomeUnknown) {
      try {
        const rec = await (deps.get ?? getReturn)(rid);
        if (rec.awb) { await repo.save(orderId, "shipping", { state: "shipped", awb: rec.awb, note: "Found at ShipMaxx after an unclear answer" }, `Return shipment ${rec.awb} found at ShipMaxx`, now(), adminId); return { result: "ok", message: `Return pickup found at ShipMaxx: ${rec.awb}.` }; }
      } catch { /* still unsure */ }
      const t = `ShipMaxx did not confirm the return shipment (${e.kind}). It may exist and the wallet may have been charged: check ShipMaxx, then press "Check the return".`;
      await repo.save(orderId, "shipping", { state: "review", note: note(t) }, note(t), now(), adminId);
      await alert(`return-ship-review-${orderId}`, `Return for order ${orderId}: ${t}`);
      return { result: "review", reason: t };
    }
    const wallet = e instanceof ShipmaxxError && e.kind === "business" && /wallet|balance/i.test(`${e.detail ?? ""} ${e.message}`);
    const t = e instanceof ShipmaxxError ? `ShipMaxx refused (${e.kind}${e.status ? ` ${e.status}` : ""}): ${e.detail || e.message}` : "Unexpected error while booking the pickup";
    await back(t);
    if (wallet) await alert("wallet-low", `A return shipment could not be created because the ShipMaxx wallet is too low. ${e instanceof ShipmaxxError ? e.detail ?? "" : ""}`);
    return { result: "failed", reason: `${note(t)} Nothing was charged.` };
  }
}

/** After a timeout: ask ShipMaxx what is true and put our record right (never creates or charges anything). */
export async function recheckReturn(orderId: string, adminId: string, deps: ReturnDeps = {}): Promise<ReturnOutcome> {
  const repo = deps.repo ?? createMongoReturnRepo();
  const now = deps.now ?? (() => new Date());
  const o = await repo.load(orderId);
  if (!o) return { result: "blocked", reason: "Order not found." };
  const r = o.shipmaxxReturn;
  if (r?.state !== "review") return { result: "blocked", reason: "This return is not waiting for a check." };
  const sm = o.shipmaxx?.orderId;
  try {
    if (r.returnOrderId) {
      const rec = await (deps.get ?? getReturn)(r.returnOrderId);
      if (rec.awb) { await repo.save(orderId, "review", { state: "shipped", awb: rec.awb, note: "Checked at ShipMaxx: the return shipment exists" }, "Admin re-checked ShipMaxx: return shipment exists", now(), adminId); return { result: "ok", message: `The return shipment exists: ${rec.awb}.` }; }
      await repo.save(orderId, "review", { state: "created", note: "Checked at ShipMaxx: no return shipment yet" }, "Admin re-checked ShipMaxx: no return shipment yet", now(), adminId);
      return { result: "ok", message: "ShipMaxx has the return order but no shipment yet. You can create the shipment again." };
    }
    if (!sm) return { result: "blocked", reason: "This order has no ShipMaxx order id." };
    const found = (await (deps.find ?? findReturnsFor)(sm))[0];
    if (found) { await repo.save(orderId, "review", { state: found.awb ? "shipped" : "created", returnOrderId: found.returnOrderId, ...(found.awb ? { awb: found.awb } : {}), note: "Checked at ShipMaxx: the return order exists" }, `Admin re-checked ShipMaxx: return order ${found.returnOrderId} exists`, now(), adminId); return { result: "ok", message: `Found the return order ${found.returnOrderId} at ShipMaxx and attached it.` }; }
    await repo.save(orderId, "review", { state: "none", note: "Checked at ShipMaxx: no return order exists" }, "Admin re-checked ShipMaxx: no return order exists, so it can be created again", now(), adminId);
    return { result: "ok", message: "ShipMaxx has no return order for this order. You can approve the pickup again." };
  } catch (e) {
    return { result: "failed", reason: `Could not read ShipMaxx to check (${e instanceof ShipmaxxError ? e.kind : "error"}). Try again in a minute.` };
  }
}

export async function checkReturnTracking(orderId: string, adminId: string, deps: ReturnDeps = {}): Promise<ReturnOutcome> {
  const repo = deps.repo ?? createMongoReturnRepo();
  const o = await repo.load(orderId);
  const r = o?.shipmaxxReturn;
  if (!o || r?.state !== "shipped" || !r.returnOrderId) return { result: "blocked", reason: "There is no return shipment to track yet." };
  try {
    const t = await (deps.track ?? trackReturn)(r.returnOrderId);
    await repo.save(orderId, "shipped", { state: "shipped", trackingStatus: t.status }, `Return courier says: ${t.status}`, (deps.now ?? (() => new Date()))(), adminId);
    return { result: "ok", message: `Return courier says: ${t.status}. Mark the order "returned" only after the item has arrived and been checked.` };
  } catch (e) {
    return { result: "failed", reason: `Could not read the return tracking (${e instanceof ShipmaxxError ? e.kind : "error"}).` };
  }
}

export function createMongoReturnRepo(): ReturnRepo {
  return {
    async load(id) { await connectToDatabase(); return ((await Order.findById(id).lean()) as any) ?? null; },
    async claim(id, from, to, now, adminId) {
      await connectToDatabase();
      const stateOk = from.includes("none") ? [{ shipmaxxReturn: { $exists: false } }, { "shipmaxxReturn.state": { $in: from } }] : [{ "shipmaxxReturn.state": { $in: from } }];
      const doc = await Order.findOneAndUpdate(
        { _id: id, fulfillmentStatus: "return_requested", "shipmaxx.orderId": { $gt: 0 }, $or: stateOk },
        { $set: { "shipmaxxReturn.state": to, "shipmaxxReturn.claimedAt": now, "shipmaxxReturn.updatedAt": now, "shipmaxxReturn.approvedBy": adminId.slice(0, 60) } },
        { new: true }
      ).lean();
      return (doc as any) ?? null;
    },
    async save(id, expect, patch, history, now, actor) {
      await connectToDatabase();
      const $set: Record<string, unknown> = { "shipmaxxReturn.state": patch.state, "shipmaxxReturn.updatedAt": now };
      if (patch.returnOrderId !== undefined) $set["shipmaxxReturn.returnOrderId"] = patch.returnOrderId;
      if (patch.awb !== undefined) $set["shipmaxxReturn.awb"] = patch.awb;
      if (patch.courier !== undefined) $set["shipmaxxReturn.courier"] = patch.courier;
      if (patch.note !== undefined) $set["shipmaxxReturn.note"] = patch.note.slice(0, 300);
      if (patch.trackingStatus !== undefined) { $set["shipmaxxReturn.trackingStatus"] = patch.trackingStatus; $set["shipmaxxReturn.trackingCheckedAt"] = now; }
      const filter = expect === "none" ? { _id: id, $or: [{ shipmaxxReturn: { $exists: false } }, { "shipmaxxReturn.state": "none" }] } : { _id: id, "shipmaxxReturn.state": expect };
      const r = await Order.updateOne(filter, { $set, $push: { statusHistory: { status: `shipmaxx_return_${patch.state}`, note: history.slice(0, 300), at: now, by: "admin", actor: actor.slice(0, 60) } } });
      return r.modifiedCount === 1;
    },
  };
}
