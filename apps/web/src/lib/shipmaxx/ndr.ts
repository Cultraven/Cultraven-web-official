/**
 * Failed deliveries (NDR) and weight disputes: the admin desk. Only endpoints from the docs:
 *   GET /ndr, POST /ndr/{id}/action          (reattempt | rto | escalate | follow_up; the docs allow bulk, max 10: not built, one at a time)
 *   GET /weight-disputes, GET /weight-disputes/{id}/history, POST /weight-disputes/{id}/accept
 * "Accept" charges the wallet and CANNOT be reversed, so it needs a second confirmation and is checked against ShipMaxx's own record.
 * Challenging a dispute (4 proof photos) is not built yet.
 * All text from ShipMaxx is cut down to plain text. Admin only (the routes enforce it).
 */
import { z } from "zod";
import { connectToDatabase } from "@/lib/db";
import { Order } from "@/lib/models/Order";
import { ShipmaxxError, maskPii } from "./errors";
import { shipmaxx } from "./index";

type Req = typeof shipmaxx.request;
const plain = (v: unknown, n: number) => String(v ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

// ── NDR ──
export const NDR_ACTIONS = ["reattempt", "rto", "escalate", "follow_up"] as const;
export type NdrAction = (typeof NDR_ACTIONS)[number];
export const NDR_STATUSES = ["pending", "action_requested", "closed"] as const;
const NdrList = z.object({ shipments: z.array(z.object({ id: z.coerce.string(), awb: z.coerce.string().nullable().optional(), order_id: z.coerce.number().nullable().optional(), reason: z.string().nullable().optional(), attempt_number: z.coerce.number().nullable().optional(), status: z.string().nullable().optional(), created_at: z.string().nullable().optional() })).max(500) });
export interface NdrRow { id: string; awb: string; orderId: number | null; reason: string; attempt: number | null; status: string; createdAt: string | null }

export async function listNdr(status?: string, request: Req = shipmaxx.request): Promise<NdrRow[]> {
  const q = status && (NDR_STATUSES as readonly string[]).includes(status) ? { status } : undefined;
  const r = await request({ path: "/ndr", ...(q ? { query: q } : {}), kind: "read" });
  const p = NdrList.safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx sent a failed-delivery list we could not read.", { status: r.status });
  return p.data.shipments.filter((s) => /^\d{1,12}$/.test(s.id)).map((s) => ({ id: s.id, awb: plain(s.awb, 60), orderId: s.order_id ?? null, reason: plain(s.reason, 200), attempt: s.attempt_number ?? null, status: plain(s.status, 40), createdAt: s.created_at ?? null }));
}

export async function ndrAction(id: string, action: NdrAction, notes: string, request: Req = shipmaxx.request): Promise<{ message: string }> {
  if (!/^\d{1,12}$/.test(id)) throw new ShipmaxxError("config", "Internal error: invalid failed-delivery id");
  if (!(NDR_ACTIONS as readonly string[]).includes(action)) throw new ShipmaxxError("config", "Internal error: invalid action");
  const r = await request({ method: "POST", path: `/ndr/${id}/action`, kind: "write", json: { action, ...(notes.trim() ? { notes: notes.trim().slice(0, 300) } : {}) } });
  const p = z.object({ message: z.string().nullable().optional() }).safeParse(r.data);
  return { message: plain(p.success ? p.data.message : "", 200) || "Action recorded" };
}

// ── Weight disputes ──
const Dispute = z.object({ id: z.coerce.number().int(), awb: z.coerce.string().nullable().optional(), order_id: z.coerce.number().nullable().optional(), order_number: z.string().nullable().optional(), courier_name: z.string().nullable().optional(), declared_weight: z.coerce.number().nullable().optional(), courier_weight: z.coerce.number().nullable().optional(), extra_charge: z.coerce.number().nullable().optional(), status: z.coerce.number().int(), status_label: z.string().nullable().optional(), created_at: z.string().nullable().optional() });
export interface DisputeRow { id: number; awb: string; orderId: number | null; orderNumber: string; courier: string; declaredKg: number | null; courierKg: number | null; extraCharge: number | null; status: number; statusLabel: string; createdAt: string | null }
const toDispute = (d: z.infer<typeof Dispute>): DisputeRow => ({ id: d.id, awb: plain(d.awb, 60), orderId: d.order_id ?? null, orderNumber: plain(d.order_number, 60), courier: plain(d.courier_name, 80), declaredKg: d.declared_weight ?? null, courierKg: d.courier_weight ?? null, extraCharge: d.extra_charge ?? null, status: d.status, statusLabel: plain(d.status_label, 40), createdAt: d.created_at ?? null });

export async function listDisputes(q: { status?: number; search?: string; limit?: number; offset?: number } = {}, request: Req = shipmaxx.request): Promise<DisputeRow[]> {
  const r = await request({ path: "/weight-disputes", kind: "read", query: { ...(q.status && q.status >= 1 && q.status <= 6 ? { status: q.status } : {}), ...(q.search ? { search: q.search.slice(0, 60) } : {}), limit: Math.min(50, Math.max(1, q.limit ?? 20)), offset: Math.max(0, q.offset ?? 0) } });
  const p = z.object({ data: z.array(Dispute) }).safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx sent a dispute list we could not read.", { status: r.status });
  return p.data.data.map(toDispute);
}

export async function disputeHistory(id: number, request: Req = shipmaxx.request): Promise<{ event: string; description: string; actor: string; at: string | null }[]> {
  if (!Number.isInteger(id) || id <= 0) throw new ShipmaxxError("config", "Internal error: invalid dispute id");
  const r = await request({ path: `/weight-disputes/${id}/history`, kind: "read" });
  const p = z.object({ data: z.array(z.object({ event: z.string().nullable().optional(), description: z.string().nullable().optional(), actor: z.string().nullable().optional(), created_at: z.string().nullable().optional() })) }).safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx sent a dispute history we could not read.", { status: r.status });
  return p.data.data.map((h) => ({ event: plain(h.event, 80), description: plain(h.description, 300), actor: plain(h.actor, 40), at: h.created_at ?? null }));
}

export type AcceptOutcome = { result: "accepted"; message: string } | { result: "blocked" | "failed" | "review"; reason: string };
const inflight = new Set<number>();

/**
 * Accepting charges the wallet and cannot be undone. The admin must have typed ACCEPT and must have seen the amount: the dispute is
 * read from ShipMaxx again and must still be "New" with exactly that extra charge.
 */
export async function acceptDispute(id: number, seenExtraCharge: number, deps: { list?: typeof listDisputes; request?: Req; record?: (d: DisputeRow, text: string) => Promise<void> } = {}): Promise<AcceptOutcome> {
  if (inflight.has(id)) return { result: "blocked", reason: "This dispute is already being accepted." };
  inflight.add(id);
  try {
    let current: DisputeRow | undefined;
    try { current = (await (deps.list ?? listDisputes)({ status: 1, limit: 50 })).find((d) => d.id === id); }
    catch (e) { return { result: "blocked", reason: `Could not read the dispute from ShipMaxx to check it (${e instanceof ShipmaxxError ? e.kind : "error"}). Nothing was charged.` }; }
    if (!current) return { result: "blocked", reason: "That dispute is not waiting for a decision any more (or is not in the first 50). Refresh the list. Nothing was charged." };
    if (current.extraCharge === null || Math.abs(current.extraCharge - seenExtraCharge) > 0.005) return { result: "blocked", reason: `The extra charge is now ₹${current.extraCharge ?? "unknown"}, not the ₹${seenExtraCharge} you saw. Refresh and look again. Nothing was charged.` };

    try {
      const r = await (deps.request ?? shipmaxx.request)({ method: "POST", path: `/weight-disputes/${id}/accept`, kind: "write" });
      const p = z.object({ status: z.string().optional(), message: z.string().nullable().optional() }).safeParse(r.data);
      if (!p.success || p.data.status !== "success") throw new ShipmaxxError("bad_response", "unclear", { outcomeUnknown: true, status: r.status });
      await deps.record?.(current, `Weight dispute ${id} accepted: ₹${current.extraCharge} charged to the ShipMaxx wallet`);
      return { result: "accepted", message: `Accepted. ₹${current.extraCharge} was charged to your ShipMaxx wallet.` };
    } catch (e) {
      if (e instanceof ShipmaxxError && e.outcomeUnknown) return { result: "review", reason: "ShipMaxx did not confirm the acceptance. It may have been accepted and charged: open the dispute list and check its status before doing anything else." };
      return { result: "failed", reason: `ShipMaxx refused: ${e instanceof ShipmaxxError ? e.detail || e.message : "unexpected error"} Nothing was charged.` };
    }
  } finally {
    inflight.delete(id);
  }
}

/** Writes an internal (never customer-visible) note on OUR order, found by its shipping number or ShipMaxx order id. */
export async function recordOnOrder(match: { awb?: string; shipmaxxOrderId?: number | null }, status: string, text: string, actor: string): Promise<void> {
  try {
    const filter = match.awb ? { "shipmaxx.awb": match.awb } : match.shipmaxxOrderId ? { "shipmaxx.orderId": match.shipmaxxOrderId } : null;
    if (!filter) return;
    await connectToDatabase();
    await Order.updateOne(filter, { $push: { statusHistory: { status: `shipmaxx_${status}`, note: maskPii(text, 280), at: new Date(), by: "admin", actor: actor.slice(0, 60) } } });
  } catch (e) {
    console.error("[shipmaxx] could not record on the order:", e instanceof Error ? maskPii(e.message, 100) : "unknown");
  }
}
