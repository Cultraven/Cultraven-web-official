/** GET /api/admin/ndr?status=pending|action_requested|closed   (admin only): failed deliveries from ShipMaxx, with our order number when we know it. */
import { NextRequest, NextResponse } from "next/server";
import { connectToDatabase } from "@/lib/db";
import { Order } from "@/lib/models/Order";
import { adminGuard } from "@/lib/shipmaxx/admin-guard";
import { ShipmaxxError } from "@/lib/shipmaxx/errors";
import { listNdr } from "@/lib/shipmaxx/ndr";
import { orderNumber } from "@/lib/email-templates";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(req: NextRequest) {
  const g = adminGuard(req, { change: false, bucket: "ndr-list", limit: 60 });
  if (g instanceof NextResponse) return g;
  try {
    const rows = await listNdr(req.nextUrl.searchParams.get("status") ?? undefined);
    await connectToDatabase();
    const awbs = rows.map((r) => r.awb).filter(Boolean);
    const orders = awbs.length ? ((await Order.find({ "shipmaxx.awb": { $in: awbs } }).select("shipmaxx.awb").lean()) as any[]) : [];
    const byAwb = new Map(orders.map((o) => [o.shipmaxx?.awb as string, String(o._id)]));
    return NextResponse.json({ rows: rows.map((r) => ({ ...r, ourOrderId: byAwb.get(r.awb) ?? null, ourOrderNumber: byAwb.has(r.awb) ? orderNumber(byAwb.get(r.awb)!) : null })) }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof ShipmaxxError) return NextResponse.json({ error: `Could not read failed deliveries from ShipMaxx (${e.kind}). Try again in a minute.` }, { status: 502, headers: NO_STORE });
    console.error("[admin/ndr] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong." }, { status: 500, headers: NO_STORE });
  }
}
