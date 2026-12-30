/**
 * POST /api/admin/orders/:id/shipmaxx   (admin only)
 *   { action: "send" }                                   send a held/failed/unsent order to ShipMaxx (one attempt)
 *   { action: "resend", confirmNotInShipmaxx: true }     the create call timed out; the admin LOOKED in ShipMaxx and it is not there
 *   { action: "link", shipmaxxOrderId: 123 }             the create call timed out; the admin found it: attach it (checked against ours)
 * Each action is recorded on the order (who, when, result). No AWB is created here: that is a separate, approved step.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminUserId, isAdminRequest } from "@/lib/admin-auth";
import { connectToDatabase } from "@/lib/db";
import { Order } from "@/lib/models/Order";
import { validId } from "@/lib/order-view";
import { isSameOrigin, parseJsonBody } from "@/lib/sanitize";
import { isShipmaxxConfigured } from "@/lib/shipmaxx/config";
import { linkShipmaxxOrder, syncShipmaxxOrder } from "@/lib/shipmaxx/order-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };
type Ctx = { params: Promise<{ id: string }> };

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("send") }),
  z.object({ action: z.literal("resend"), confirmNotInShipmaxx: z.literal(true) }),
  z.object({ action: z.literal("link"), shipmaxxOrderId: z.number().int().positive() }),
]);

export async function POST(req: NextRequest, { params }: Ctx) {
  if (!isAdminRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  const parsed = await parseJsonBody(req, 2 * 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const b = Body.safeParse(parsed.data);
  if (!b.success) return NextResponse.json({ error: "Unknown action. For a resend, tick the box to confirm you checked ShipMaxx." }, { status: 422 });
  if (!isShipmaxxConfigured()) return NextResponse.json({ error: "ShipMaxx is not set up on the server yet." }, { status: 503 });

  const actorId = getAdminUserId(req) ?? "unknown";
  try {
    let message: string;
    if (b.data.action === "link") {
      const r = await linkShipmaxxOrder(id, b.data.shipmaxxOrderId, {}, actorId);
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: 409, headers: NO_STORE });
      message = "Linked and checked: ShipMaxx's order matches ours.";
    } else {
      const r = await syncShipmaxxOrder(id, { manual: true, from: b.data.action === "send" ? ["not_sent", "failed"] : ["review"], actorId });
      if (r.result === "skipped") return NextResponse.json({ error: r.reason ?? "Nothing was sent." }, { status: 409, headers: NO_STORE });
      message = r.result === "created" ? "Sent to ShipMaxx and checked." : r.result === "review" ? `Held for review: ${r.reason}` : `ShipMaxx did not take it: ${r.reason}`;
    }
    await connectToDatabase();
    const order = (await Order.findById(id).select("shipmaxx").lean()) as any;
    return NextResponse.json({ ok: true, message, shipmaxx: order?.shipmaxx ?? null }, { headers: NO_STORE });
  } catch (e) {
    console.error("[admin/orders/shipmaxx] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong. Check the order's ShipMaxx note and try again." }, { status: 500, headers: NO_STORE });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
