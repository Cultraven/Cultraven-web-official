/**
 * POST /api/admin/orders/:id/shipping-number   (admin only)
 *   { action: "cancel", reason, alsoCancelOrder? }          cancel the shipping number at ShipMaxx (optionally the order too)
 *   { action: "resolve", outcome: "none" | "found" | "cancelled" | "active", awb? }
 *        after a timeout the admin looked in ShipMaxx and tells us what is true (see lib/shipmaxx/awb-review.ts)
 * Every action is recorded on the order with the admin's id.
 */
import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import { getAdminUserId, isAdminRequest } from "@/lib/admin-auth";
import { releaseOrderStock } from "@/lib/inventory";
import { notifyStatusChange } from "@/lib/order-notify";
import { validId } from "@/lib/order-view";
import { isSameOrigin, parseJsonBody, rateLimit, retryHeaders } from "@/lib/sanitize";
import { resolveAwbReview } from "@/lib/shipmaxx/awb-review";
import { cancelShippingNumber } from "@/lib/shipmaxx/cancel";
import { isShipmaxxConfigured } from "@/lib/shipmaxx/config";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };
type Ctx = { params: Promise<{ id: string }> };

const Cancel = z.object({ action: z.literal("cancel"), reason: z.string().trim().min(3).max(200), alsoCancelOrder: z.boolean().default(false) });
const Resolve = z.discriminatedUnion("outcome", [
  z.object({ action: z.literal("resolve"), outcome: z.literal("none") }),
  z.object({ action: z.literal("resolve"), outcome: z.literal("found"), awb: z.string().trim().regex(/^[A-Za-z0-9\-_/]{4,60}$/) }),
  z.object({ action: z.literal("resolve"), outcome: z.literal("cancelled"), alsoCancelOrder: z.boolean().default(false), reason: z.string().trim().max(200).optional() }),
  z.object({ action: z.literal("resolve"), outcome: z.literal("active") }),
]);
const Body = z.union([Cancel, Resolve]);

export async function POST(req: NextRequest, { params }: Ctx) {
  if (!isAdminRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  const parsed = await parseJsonBody(req, 2 * 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const b = Body.safeParse(parsed.data);
  if (!b.success) return NextResponse.json({ error: "Please give a reason (at least 3 letters) or choose one of the options." }, { status: 422 });
  if (!isShipmaxxConfigured()) return NextResponse.json({ error: "ShipMaxx is not set up on the server yet." }, { status: 503 });

  const adminId = getAdminUserId(req) ?? "unknown";
  const rl = rateLimit(`awb-cancel:${adminId}`, 20, 60_000);
  if (!rl.ok) return NextResponse.json({ error: "Too many attempts. Wait a minute." }, { status: 429, headers: retryHeaders(rl) });

  try {
    if (b.data.action === "cancel") {
      const r = await cancelShippingNumber(id, adminId, { reason: b.data.reason, alsoCancelOrder: b.data.alsoCancelOrder });
      if (r.result === "cancelled") {
        if (r.orderCancelled) {
          after(async () => { await releaseOrderStock(id); await notifyStatusChange(id, { status: "cancelled", note: b.data.action === "cancel" ? b.data.reason : undefined }); });
        }
        return NextResponse.json({ ok: true, orderCancelled: r.orderCancelled, refundPending: r.refundPending, message: `Shipping number cancelled at ShipMaxx. ShipMaxx returns the shipping charge to your wallet.${r.orderCancelled ? (r.refundPending ? " The order is cancelled and its customer refund is now pending." : " The order is cancelled.") : " The order itself is unchanged."}` }, { headers: NO_STORE });
      }
      if (r.result === "blocked") return NextResponse.json({ ok: false, error: r.reason }, { status: 409, headers: NO_STORE });
      if (r.result === "review") return NextResponse.json({ ok: false, held: true, error: r.reason }, { status: 202, headers: NO_STORE });
      return NextResponse.json({ ok: false, error: r.reason }, { status: 502, headers: NO_STORE });
    }

    const input = b.data.outcome === "found" ? { outcome: "found" as const, awb: b.data.awb } : b.data.outcome === "cancelled" ? { outcome: "cancelled" as const, alsoCancelOrder: b.data.alsoCancelOrder, reason: b.data.reason } : { outcome: b.data.outcome };
    const r = await resolveAwbReview(id, adminId, input);
    if (!r.ok) return NextResponse.json({ ok: false, error: r.error }, { status: 409, headers: NO_STORE });
    if (r.orderCancelled) after(async () => { await releaseOrderStock(id); await notifyStatusChange(id, { status: "cancelled" }); });
    return NextResponse.json({ ok: true, message: r.message, orderCancelled: !!r.orderCancelled }, { headers: NO_STORE });
  } catch (e) {
    console.error("[admin/orders/shipping-number] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong. Check the order's ShipMaxx card before trying again." }, { status: 500, headers: NO_STORE });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
