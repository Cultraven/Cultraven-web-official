/**
 * Sends a CONFIRMED order to ShipMaxx (creates the order record there; no shipment, no money spent: the AWB is Step 4 and needs
 * an admin's approval). Rules (SHIPMAXX_SECURITY_RULES.md, sections 4 and 7):
 *   - only after payment is verified (online) or the customer confirmed with the emailed code (COD)
 *   - online-paid orders go as "prepaid", COD orders as "cod", never mixed
 *   - exactly one creator per order (an atomic claim in the database), so a repeated webhook or double click cannot make two
 *   - ShipMaxx's own order_id is saved separately from our order number
 *   - afterwards the order is fetched back and its total and payment type must match ours; otherwise it is held for a person
 *   - a timeout / dropped connection / 5xx on create is NEVER retried: it is held ("review") because we cannot know if it went through
 *   - 400/422 style refusals are shown to the admin ("failed") and retried only by an admin after fixing the cause
 * Switch: SHIPMAXX_ORDER_SYNC=on turns the automatic sending on. The owner turns it on after ShipMaxx is tested (rules, section 13).
 */
import { connectToDatabase } from "@/lib/db";
import { Order, type ShipmaxxState } from "@/lib/models/Order";
import { isShipmaxxConfigured } from "./config";
import { ShipmaxxError, maskPii } from "./errors";
import { alertAdmins } from "./index";
import { buildCreatePayload, compareWithOurs, createShipmaxxOrder, fetchShipmaxxOrder, getChannelId, getPackageSize, getPickupAddressId, shipmaxxOrderNumber, type SourceOrder } from "./orders";

export type SyncOutcome = { result: "skipped" | "created" | "review" | "failed"; reason?: string };

export interface SyncRepo {
  /** Atomically takes the order if it is confirmed, not cancelled and in one of the `from` states. null = someone else has it / not eligible. */
  claim(id: string, from: ShipmaxxState[], now: Date, orderNumber: string): Promise<(SourceOrder & { paymentStatus?: string }) | null>;
  /** Writes the result, but only while the order is still in `expect`. false = it changed under us. */
  save(id: string, expect: ShipmaxxState, patch: { state: ShipmaxxState; orderId?: number; note?: string; verified?: boolean }, history: { note: string; by: "system" | "admin" }, now: Date): Promise<boolean>;
  load(id: string): Promise<(SourceOrder & { shipmaxx?: { state?: ShipmaxxState; orderId?: number } }) | null>;
}

export interface SyncDeps {
  repo?: SyncRepo;
  enabled?: () => boolean;
  now?: () => Date;
  create?: typeof createShipmaxxOrder;
  fetchOrder?: typeof fetchShipmaxxOrder;
  ids?: () => { pickupAddressId: number; channelId: number };
  pkg?: typeof getPackageSize;
  alert?: (kind: string, text: string) => Promise<void>;
}

export const syncEnabled = () => process.env.SHIPMAXX_ORDER_SYNC === "on" && isShipmaxxConfigured();

const note = (s: string) => maskPii(s, 280);

export async function syncShipmaxxOrder(orderId: string, opts: { /** admin pressed the button */ manual?: boolean; from?: ShipmaxxState[]; actor?: "system" | "admin"; actorId?: string } = {}, deps: SyncDeps = {}): Promise<SyncOutcome> {
  const repo = deps.repo ?? createMongoSyncRepo();
  const now = deps.now ?? (() => new Date());
  const by = opts.actor ?? (opts.manual ? "admin" : "system");
  const who = opts.actorId ? ` [admin ${opts.actorId.slice(0, 40)}]` : "";
  const alert = deps.alert ?? alertAdmins;
  if (!opts.manual && !(deps.enabled ?? syncEnabled)()) return { result: "skipped", reason: "automatic sending to ShipMaxx is off" };
  if (!(deps.enabled ?? (() => isShipmaxxConfigured()))() && opts.manual) return { result: "skipped", reason: "ShipMaxx is not set up" };

  const number = shipmaxxOrderNumber(orderId);
  const order = await repo.claim(orderId, opts.from ?? ["not_sent"], now(), number);
  if (!order) return { result: "skipped", reason: "not confirmed yet, already sent, or already being sent" };

  const finish = async (patch: Parameters<SyncRepo["save"]>[2], text: string, expect: ShipmaxxState = "creating") => {
    const ok = await repo.save(orderId, expect, patch, { note: text + who, by }, now());
    if (!ok) console.error("[shipmaxx] order changed while saving its ShipMaxx state:", orderId);
    if (patch.state === "review" || patch.state === "failed") await alert(`order-${number}`, `Order ${number} needs a look: ${text}`).catch(() => undefined);
    return patch.state;
  };

  // 1. Build the request from OUR saved order (never from anything the browser sent).
  let payload: ReturnType<typeof buildCreatePayload>;
  try {
    payload = buildCreatePayload(order, (deps.ids ?? (() => ({ pickupAddressId: getPickupAddressId(), channelId: getChannelId() })))(), (deps.pkg ?? getPackageSize)());
  } catch (e) {
    const t = e instanceof ShipmaxxError ? e.message : "Could not prepare the order";
    await finish({ state: "failed", note: note(t) }, note(t));
    return { result: "failed", reason: note(t) };
  }

  // 2. Create it at ShipMaxx. Exactly one attempt.
  let smId: number;
  try {
    smId = (await (deps.create ?? createShipmaxxOrder)(payload)).orderId;
  } catch (e) {
    if (e instanceof ShipmaxxError && e.outcomeUnknown) {
      const t = `ShipMaxx did not confirm the order (${e.kind}). It may or may not exist there: search ShipMaxx for ${number} before trying again.`;
      await finish({ state: "review", note: note(t) }, t);
      return { result: "review", reason: t };
    }
    const t = e instanceof ShipmaxxError ? `ShipMaxx refused the order (${e.kind}${e.status ? ` ${e.status}` : ""}): ${e.detail || e.message}` : "Unexpected error while sending the order";
    await finish({ state: "failed", note: note(t) }, note(t));
    return { result: "failed", reason: note(t) };
  }

  // 3. Save ShipMaxx's id straight away, so a later problem can never make us forget it.
  await finish({ state: "created", orderId: smId, note: "Created at ShipMaxx; checking the details" }, `ShipMaxx order ${smId} created`);

  // 4. Fetch it back: total and payment type must match ours.
  try {
    const theirs = await (deps.fetchOrder ?? fetchShipmaxxOrder)(smId);
    const diff = compareWithOurs(order, theirs, smId);
    if (diff) {
      await finish({ state: "review", orderId: smId, note: note(`ShipMaxx's copy differs: ${diff}`) }, `ShipMaxx's copy differs: ${diff}. Do not ship.`, "created");
      return { result: "review", reason: diff };
    }
    await finish({ state: "created", orderId: smId, verified: true, note: "Checked: matches our order" }, "ShipMaxx order checked: total and payment type match", "created");
    return { result: "created" };
  } catch (e) {
    // Created but not yet verified: stays "created" without a verified stamp; the shipping step checks again before any AWB.
    await repo.save(orderId, "created", { state: "created", orderId: smId, note: "Created; could not check it yet" }, { note: "Created at ShipMaxx; the check will be repeated before shipping", by: "system" }, now()).catch(() => undefined);
    return { result: "created", reason: e instanceof ShipmaxxError ? `created, but not verified (${e.kind})` : "created, but not verified" };
  }
}

/** Used by the payment and COD paths: never throws, never blocks the customer's response. */
export async function triggerShipmaxxSync(orderId: string): Promise<void> {
  try {
    const r = await syncShipmaxxOrder(orderId);
    if (r.result === "review" || r.result === "failed") console.warn(`[shipmaxx] order ${orderId} ${r.result}`);
  } catch (e) {
    console.error("[shipmaxx] order sync crashed:", e instanceof Error ? maskPii(e.message, 120) : "unknown");
  }
}

/**
 * Admin: an order is in "review" because the create call timed out, and the admin FOUND it in ShipMaxx. Attach that id after checking
 * that ShipMaxx's copy matches ours. Nothing is created.
 */
export async function linkShipmaxxOrder(orderId: string, smOrderId: number, deps: SyncDeps = {}, actorId?: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const repo = deps.repo ?? createMongoSyncRepo();
  const now = deps.now ?? (() => new Date());
  if (!Number.isInteger(smOrderId) || smOrderId <= 0) return { ok: false, error: "That is not a ShipMaxx order id." };
  const order = await repo.load(orderId);
  if (!order) return { ok: false, error: "Order not found." };
  const st = order.shipmaxx?.state ?? "not_sent";
  if (!["review", "failed", "not_sent"].includes(st)) return { ok: false, error: `This order is already "${st}" at ShipMaxx.` };
  try {
    const theirs = await (deps.fetchOrder ?? fetchShipmaxxOrder)(smOrderId);
    const diff = compareWithOurs(order, theirs, smOrderId);
    if (diff) return { ok: false, error: `That ShipMaxx order does not match ours: ${diff}` };
  } catch (e) {
    return { ok: false, error: e instanceof ShipmaxxError ? `Could not read that order from ShipMaxx (${e.kind}).` : "Could not read that order from ShipMaxx." };
  }
  const saved = await repo.save(orderId, st, { state: "created", orderId: smOrderId, verified: true, note: "Linked by an admin; checked: matches our order" }, { note: `Admin linked ShipMaxx order ${smOrderId} (checked: matches)${actorId ? ` [admin ${actorId.slice(0, 40)}]` : ""}`, by: "admin" }, now());
  return saved ? { ok: true } : { ok: false, error: "The order changed while linking. Refresh and try again." };
}

// ── Database repository ────────────────────────────────────────────────────────

export function createMongoSyncRepo(): SyncRepo {
  return {
    async claim(id, from, now, orderNumber) {
      await connectToDatabase();
      const stateOk = from.includes("not_sent") ? [{ shipmaxx: { $exists: false } }, { "shipmaxx.state": { $in: from } }] : [{ "shipmaxx.state": { $in: from } }];
      const doc = await Order.findOneAndUpdate(
        {
          _id: id,
          fulfillmentStatus: { $nin: ["cancelled", "rto", "returned"] },
          $and: [
            { $or: stateOk },
            { $or: [{ paymentMethod: "razorpay", paymentStatus: "paid" }, { paymentMethod: "cod", codVerifiedAt: { $ne: null } }] },
          ],
        },
        { $set: { "shipmaxx.state": "creating", "shipmaxx.claimedAt": now, "shipmaxx.orderNumber": orderNumber, "shipmaxx.updatedAt": now, "shipmaxx.verifiedAt": null }, $inc: { "shipmaxx.attempts": 1 } },
        { new: true }
      ).lean();
      return (doc as any) ?? null;
    },
    async save(id, expect, patch, history, now) {
      await connectToDatabase();
      const $set: Record<string, unknown> = { "shipmaxx.state": patch.state, "shipmaxx.updatedAt": now };
      if (patch.orderId !== undefined) $set["shipmaxx.orderId"] = patch.orderId;
      if (patch.note !== undefined) $set["shipmaxx.note"] = patch.note;
      if (patch.verified) $set["shipmaxx.verifiedAt"] = now;
      const filter = expect === "not_sent" ? { _id: id, $or: [{ shipmaxx: { $exists: false } }, { "shipmaxx.state": "not_sent" }] } : { _id: id, "shipmaxx.state": expect };
      const r = await Order.updateOne(filter, { $set, $push: { statusHistory: { status: `shipmaxx_${patch.state}`, note: history.note.slice(0, 300), at: now, by: history.by } } });
      return r.modifiedCount === 1;
    },
    async load(id) { await connectToDatabase(); return ((await Order.findById(id).lean()) as any) ?? null; },
  };
}
