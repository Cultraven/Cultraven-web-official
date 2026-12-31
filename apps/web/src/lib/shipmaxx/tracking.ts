/**
 * Courier tracking, kept in OUR database and refreshed by a scheduled job (rules, section 9): customers read our copy, so page views
 * never use up ShipMaxx's 2-requests-per-second. Uses GET /shipping/track-shipment?awb=... from the docs:
 *   { awb, current_status, history: [{ status, timestamp, location }] }
 *
 * The docs do not list the status words ShipMaxx uses (only examples such as "Picked Up" and "In-Transit"), so the mapping below is
 * keyword based and CAREFUL: a status we do not recognise changes nothing about the order; it is only stored and shown, and the admins
 * are told so it can be added. Orders only ever move FORWARD; cancelled, delivered, returned and held orders are never overridden.
 */
import { z } from "zod";
import { connectToDatabase } from "@/lib/db";
import { Order } from "@/lib/models/Order";
import { releaseOrderStock } from "@/lib/inventory";
import { notifyStatusChange } from "@/lib/order-notify";
import { ShipmaxxError, maskPii } from "./errors";
import { alertAdmins, shipmaxx } from "./index";

export interface TrackEvent { status: string; location: string; at: Date | null }
export interface TrackSnapshot { status: string; location: string; at: Date | null; events: TrackEvent[] }

const Answer = z.object({
  current_status: z.string().min(1).max(200),
  history: z.array(z.object({ status: z.string().max(200).nullable().optional(), timestamp: z.string().max(80).nullable().optional(), location: z.string().max(200).nullable().optional() })).max(500).optional(),
});

const plain = (v: unknown, n: number) => String(v ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const when = (v: unknown): Date | null => { if (!v) return null; const d = new Date(String(v)); return Number.isNaN(d.getTime()) ? null : d; };

export async function fetchTracking(awb: string, request: typeof shipmaxx.request = shipmaxx.request): Promise<TrackSnapshot> {
  if (!/^[A-Za-z0-9\-_/]{4,60}$/.test(awb)) throw new ShipmaxxError("config", "Internal error: invalid shipping number");
  const r = await request({ path: "/shipping/track-shipment", query: { awb }, kind: "read" });
  const p = Answer.safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx sent tracking we could not read.", { status: r.status });
  const events = (p.data.history ?? [])
    .map((h) => ({ status: plain(h.status, 80), location: plain(h.location, 80), at: when(h.timestamp) }))
    .filter((e) => e.status)
    .sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));
  const last = events[events.length - 1];
  return { status: plain(p.data.current_status, 80), location: last?.location ?? "", at: last?.at ?? null, events: events.slice(-30) };
}

// ── Mapping ────────────────────────────────────────────────────────────────────

export type CourierKind = "delivered" | "out_for_delivery" | "in_transit" | "failed" | "rto_done" | "rto_moving" | "cancelled" | "pending" | "unknown";
export type MappedTarget = "delivered" | "out_for_delivery" | "shipped" | "delivery_failed" | "rto" | null;

export function mapCourierStatus(raw: string): { kind: CourierKind; target: MappedTarget } {
  const s = ` ${raw.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  const has = (re: RegExp) => re.test(s);
  if (has(/ cancel/)) return { kind: "cancelled", target: null };
  if (has(/ rto | return(ed)? to (origin|seller|shipper|sender|warehouse) | rts /)) {
    return has(/ (delivered|received|reached|completed) | returned to /) ? { kind: "rto_done", target: "rto" } : { kind: "rto_moving", target: null };
  }
  if (has(/ undeliver| not deliver| delivery (failed|attempt)| attempt (failed|unsuccess)| unsuccessful| refused| not available| ndr | consignee (unavailable|refused)/)) return { kind: "failed", target: "delivery_failed" };
  if (has(/ not picked| pick ?up (pending|scheduled|requested|exception|rescheduled|failed)| awaiting pick| ready for pick| out for pick| manifest| label | booked | order (placed|created)| created | pending /)) return { kind: "pending", target: null };
  if (has(/ out for delivery | ofd /)) return { kind: "out_for_delivery", target: "out_for_delivery" };
  if (has(/ delivered /)) return { kind: "delivered", target: "delivered" };
  if (has(/ picked up | pickup done | in transit | intransit | dispatched | shipped | received at | reached | arrived | departed | forwarded | at hub | in scan | out scan /)) return { kind: "in_transit", target: "shipped" };
  return { kind: "unknown", target: null };
}

const RANK: Record<string, number> = { processing: 0, confirmed: 1, packed: 2, shipped: 3, out_for_delivery: 4, delivered: 5 };
const FINAL = ["cancelled", "delivered", "returned", "rto", "return_requested", "on_hold"];

/** The status the order may move to, or null. Forward only; final and held orders are never overridden. */
export function nextOrderStatus(current: string, target: MappedTarget): string | null {
  if (!target || target === current || FINAL.includes(current)) return null;
  if (target === "rto") return ["shipped", "out_for_delivery", "delivery_failed"].includes(current) ? "rto" : null;
  if (target === "delivery_failed") return ["packed", "shipped", "out_for_delivery"].includes(current) ? "delivery_failed" : null;
  if (current === "delivery_failed") return ["shipped", "out_for_delivery", "delivered"].includes(target) ? target : null;
  return RANK[current] !== undefined && RANK[target] > RANK[current] ? target : null;
}

// ── Applying it ────────────────────────────────────────────────────────────────

export interface TrackOrder { _id: unknown; paymentMethod: "razorpay" | "cod"; paymentStatus?: string; fulfillmentStatus: string; shipmaxx?: { awb?: string; awbState?: string } }
export interface TrackRepo {
  listDue(now: Date, minAgeMs: number, limit: number): Promise<TrackOrder[]>;
  load(id: string): Promise<TrackOrder | null>;
  saveSnapshot(id: string, snap: TrackSnapshot, now: Date): Promise<void>;
  /** Compare-and-set on the status we saw. true = moved (the customer should hear about it). */
  moveStatus(id: string, from: string, to: string, change: { note: string; deliveredAt?: Date | null; refundPending: boolean; adminNote?: string }, now: Date): Promise<boolean>;
}
export interface TrackDeps {
  repo?: TrackRepo;
  fetch?: typeof fetchTracking;
  now?: () => Date;
  notify?: (id: string, status: string) => Promise<void>;
  releaseStock?: (id: string) => Promise<void>;
  alert?: (kind: string, text: string) => Promise<void>;
}
export type TrackOutcome = { result: "updated" | "unchanged" | "skipped" | "error"; status?: string; moved?: string; reason?: string };

export async function trackOne(orderId: string, deps: TrackDeps = {}): Promise<TrackOutcome> {
  const repo = deps.repo ?? createMongoTrackRepo();
  const now = (deps.now ?? (() => new Date()))();
  const o = await repo.load(orderId);
  const awb = o?.shipmaxx?.awb;
  if (!o || !awb || o.shipmaxx?.awbState !== "created") return { result: "skipped", reason: "no active shipping number" };
  if (["delivered", "returned", "cancelled", "rto"].includes(o.fulfillmentStatus)) return { result: "skipped", reason: "tracking has finished for this order" };

  let snap: TrackSnapshot;
  try { snap = await (deps.fetch ?? fetchTracking)(awb); } catch (e) { return { result: "error", reason: e instanceof ShipmaxxError ? e.kind : "error" }; }
  await repo.saveSnapshot(orderId, snap, now);

  const mapped = mapCourierStatus(snap.status);
  const alert = deps.alert ?? alertAdmins;
  if (mapped.kind === "unknown") await alert(`track-unmapped-${snap.status.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}`, `ShipMaxx reported a tracking status we do not know yet: "${snap.status}" (order ${orderId}). It is shown to customers as-is and changes nothing. Tell me and I will add it.`).catch(() => undefined);
  if (mapped.kind === "cancelled") await alert(`track-cancelled-${orderId}`, `ShipMaxx shows order ${orderId} as cancelled ("${snap.status}"). Check it: nothing was changed on our side.`).catch(() => undefined);

  const to = nextOrderStatus(o.fulfillmentStatus, mapped.target);
  if (!to) return { result: "unchanged", status: snap.status };
  const deliveredAt = to === "delivered" ? [...snap.events].reverse().find((e) => mapCourierStatus(e.status).target === "delivered")?.at ?? now : undefined;
  const moved = await repo.moveStatus(orderId, o.fulfillmentStatus, to, {
    note: `Courier update: ${snap.status}${snap.location ? ` (${snap.location})` : ""}`,
    deliveredAt,
    refundPending: to === "rto" && o.paymentStatus === "paid",
    adminNote: to === "delivered" && o.paymentMethod === "cod" ? "COD parcel delivered: the courier collected the cash. Mark the payment as paid when the money reaches you." : undefined,
  }, now);
  if (!moved) return { result: "unchanged", status: snap.status, reason: "the order changed while checking" };
  await (deps.notify ?? ((id, status) => notifyStatusChange(id, { status })))(orderId, to).catch(() => undefined);
  if (to === "rto") await (deps.releaseStock ?? releaseOrderStock)(orderId).catch(() => undefined);
  return { result: "updated", status: snap.status, moved: to };
}

export interface BatchResult { checked: number; updated: number; unchanged: number; errors: number; stoppedEarly?: string }

/** One run of the scheduled job: the orders that have waited longest, within a time budget, stopping if ShipMaxx says it is busy. */
export async function runTrackingBatch(opts: { limit?: number; minAgeMs?: number; budgetMs?: number } = {}, deps: TrackDeps = {}): Promise<BatchResult> {
  const repo = deps.repo ?? createMongoTrackRepo();
  const now = deps.now ?? (() => new Date());
  const started = now().getTime();
  const budget = opts.budgetMs ?? 45_000;
  const due = await repo.listDue(now(), opts.minAgeMs ?? 25 * 60_000, opts.limit ?? 15);
  const r: BatchResult = { checked: 0, updated: 0, unchanged: 0, errors: 0 };
  for (const o of due) {
    if (now().getTime() - started > budget) { r.stoppedEarly = "time budget used"; break; }
    const t = await trackOne(String(o._id), { ...deps, repo });
    r.checked++;
    if (t.result === "updated") r.updated++; else if (t.result === "error") { r.errors++; if (t.reason === "rate_limit" || t.reason === "auth") { r.stoppedEarly = t.reason; break; } } else r.unchanged++;
  }
  return r;
}

// ── Database repository ────────────────────────────────────────────────────────

export const ACTIVE_TRACK_STATUSES = ["packed", "shipped", "out_for_delivery", "delivery_failed"] as const;

export function createMongoTrackRepo(): TrackRepo {
  return {
    async listDue(now, minAgeMs, limit) {
      await connectToDatabase();
      const cutoff = new Date(now.getTime() - minAgeMs);
      return (await Order.find({ "shipmaxx.awbState": "created", "shipmaxx.awb": { $nin: [null, ""] }, fulfillmentStatus: { $in: [...ACTIVE_TRACK_STATUSES] }, $or: [{ "shipmaxx.trackingCheckedAt": null }, { "shipmaxx.trackingCheckedAt": { $exists: false } }, { "shipmaxx.trackingCheckedAt": { $lt: cutoff } }] })
        .sort({ "shipmaxx.trackingCheckedAt": 1 }).limit(Math.min(limit, 50)).select("paymentMethod paymentStatus fulfillmentStatus shipmaxx.awb shipmaxx.awbState").lean()) as any;
    },
    async load(id) { await connectToDatabase(); return ((await Order.findById(id).select("paymentMethod paymentStatus fulfillmentStatus shipmaxx.awb shipmaxx.awbState").lean()) as any) ?? null; },
    async saveSnapshot(id, snap, now) {
      await connectToDatabase();
      await Order.updateOne({ _id: id, "shipmaxx.awbState": "created" }, { $set: { "shipmaxx.trackingCheckedAt": now, "shipmaxx.tracking": { status: snap.status, location: snap.location, at: snap.at, events: snap.events.map((e) => ({ status: e.status, location: e.location, at: e.at })) } } });
    },
    async moveStatus(id, from, to, change, now) {
      await connectToDatabase();
      const $set: Record<string, unknown> = { fulfillmentStatus: to };
      if (change.deliveredAt) $set.deliveredAt = change.deliveredAt;
      if (change.refundPending) $set.paymentStatus = "refund_pending";
      const update: Record<string, unknown> = { $set, $push: { statusHistory: { status: to, note: maskPii(change.note, 200), at: now, by: "system" }, ...(change.adminNote ? { adminNotes: { text: change.adminNote, at: now } } : {}) } };
      const r = await Order.updateOne({ _id: id, fulfillmentStatus: from }, update);
      return r.modifiedCount === 1;
    },
  };
}
