/**
 * GET /api/admin/orders/:id/label   (admin only)
 * Downloads the shipping label PDF from ShipMaxx. The shipping number comes from OUR database for this order, never from the request.
 * The label shows the customer's name, address and phone, so it is never cached and never reachable without an admin login.
 */
import { NextRequest, NextResponse } from "next/server";
import { isAdminRequest } from "@/lib/admin-auth";
import { connectToDatabase } from "@/lib/db";
import { Order } from "@/lib/models/Order";
import { validId } from "@/lib/order-view";
import { rateLimit, retryHeaders } from "@/lib/sanitize";
import { getAdminUserId } from "@/lib/admin-auth";
import { isShipmaxxConfigured } from "@/lib/shipmaxx/config";
import { ShipmaxxError } from "@/lib/shipmaxx/errors";
import { downloadLabel } from "@/lib/shipmaxx/labels";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
type Ctx = { params: Promise<{ id: string }> };
const PRIVATE = { "Cache-Control": "private, no-store, max-age=0", "X-Content-Type-Options": "nosniff" };

export async function GET(req: NextRequest, { params }: Ctx) {
  if (!isAdminRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  if (!isShipmaxxConfigured()) return NextResponse.json({ error: "ShipMaxx is not set up on the server yet." }, { status: 503 });
  const rl = rateLimit(`label:${getAdminUserId(req) ?? "x"}`, 30, 60_000);
  if (!rl.ok) return NextResponse.json({ error: "Too many downloads. Wait a minute." }, { status: 429, headers: retryHeaders(rl) });

  try {
    await connectToDatabase();
    const o = (await Order.findById(id).select("shipmaxx").lean()) as any;
    const awb = o?.shipmaxx?.awb as string | undefined;
    if (!o) return NextResponse.json({ error: "Order not found" }, { status: 404 });
    if (!awb || ["cancelled", "none"].includes(o.shipmaxx?.awbState ?? "none")) return NextResponse.json({ error: "This order has no active shipping number." }, { status: 404, headers: PRIVATE });
    const pdf = await downloadLabel(awb);
    return new NextResponse(new Uint8Array(pdf), { status: 200, headers: { ...PRIVATE, "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="label-${awb.replace(/[^A-Za-z0-9_-]/g, "")}.pdf"` } });
  } catch (e) {
    if (e instanceof ShipmaxxError) return NextResponse.json({ error: e.kind === "bad_response" ? e.message : "Could not get the label from ShipMaxx right now. Try again in a minute." }, { status: 502, headers: PRIVATE });
    console.error("[admin/orders/label] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong." }, { status: 500, headers: PRIVATE });
  }
}
