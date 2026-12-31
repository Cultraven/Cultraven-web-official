/**
 * POST /api/admin/orders/:id/return   (admin only)
 *   { action: "approve" }                         create the return order at ShipMaxx (no money spent)
 *   { action: "ship", carrierVariantId }          create the return shipment (SPENDS WALLET MONEY; off until SHIPMAXX_RETURN_SHIP=on)
 *   { action: "recheck" }                         after a timeout: ask ShipMaxx what is true and fix our record
 *   { action: "track" }                           read the return courier's status
 * The customer's refund is not touched here.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { validId } from "@/lib/order-view";
import { parseJsonBody } from "@/lib/sanitize";
import { adminGuard } from "@/lib/shipmaxx/admin-guard";
import { approveReturnPickup, checkReturnTracking, recheckReturn, shipReturnPickup, type ReturnOutcome } from "@/lib/shipmaxx/return-flow";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };
type Ctx = { params: Promise<{ id: string }> };
const Body = z.union([
  z.object({ action: z.literal("approve") }),
  z.object({ action: z.literal("ship"), carrierVariantId: z.number().int().positive() }),
  z.object({ action: z.literal("recheck") }),
  z.object({ action: z.literal("track") }),
]);

export async function POST(req: NextRequest, { params }: Ctx) {
  const g = adminGuard(req, { change: true, bucket: "return", limit: 20 });
  if (g instanceof NextResponse) return g;
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  const parsed = await parseJsonBody(req, 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const b = Body.safeParse(parsed.data);
  if (!b.success) return NextResponse.json({ error: "Unknown action, or the carrier id is missing." }, { status: 422 });
  try {
    const r: ReturnOutcome = b.data.action === "approve" ? await approveReturnPickup(id, g.adminId)
      : b.data.action === "ship" ? await shipReturnPickup(id, g.adminId, { carrierVariantId: b.data.carrierVariantId })
      : b.data.action === "recheck" ? await recheckReturn(id, g.adminId)
      : await checkReturnTracking(id, g.adminId);
    if (r.result === "ok") return NextResponse.json({ ok: true, message: r.message }, { headers: NO_STORE });
    if (r.result === "blocked") return NextResponse.json({ ok: false, error: r.reason }, { status: 409, headers: NO_STORE });
    if (r.result === "review") return NextResponse.json({ ok: false, held: true, error: r.reason }, { status: 202, headers: NO_STORE });
    return NextResponse.json({ ok: false, error: r.reason }, { status: 502, headers: NO_STORE });
  } catch (e) {
    console.error("[admin/orders/return] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong. Check the order's return card before trying again." }, { status: 500, headers: NO_STORE });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
