/**
 * POST /api/admin/orders/:id/ship   { confirm: true }   (admin only)
 * "Approve and ship": creates the shipping number (AWB) at ShipMaxx for THIS order. It spends money from the ShipMaxx wallet.
 * All the safety logic is in lib/shipmaxx/ship.ts. Every attempt is written to the order's history with the admin's id.
 */
import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import { getAdminUserId, isAdminRequest } from "@/lib/admin-auth";
import { validId } from "@/lib/order-view";
import { notifyStatusChange } from "@/lib/order-notify";
import { isSameOrigin, parseJsonBody, rateLimit, retryHeaders } from "@/lib/sanitize";
import { isShipmaxxConfigured } from "@/lib/shipmaxx/config";
import { approveAndShip } from "@/lib/shipmaxx/ship";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };
type Ctx = { params: Promise<{ id: string }> };
const Body = z.object({ confirm: z.literal(true) });

export async function POST(req: NextRequest, { params }: Ctx) {
  if (!isAdminRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  const parsed = await parseJsonBody(req, 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  if (!Body.safeParse(parsed.data).success) return NextResponse.json({ error: "Please confirm that you approve spending wallet money on this shipping number." }, { status: 422 });
  if (!isShipmaxxConfigured()) return NextResponse.json({ error: "ShipMaxx is not set up on the server yet." }, { status: 503 });

  const adminId = getAdminUserId(req) ?? "unknown";
  const rl = rateLimit(`ship:${adminId}`, 20, 60_000);
  if (!rl.ok) return NextResponse.json({ error: "Too many shipping attempts. Wait a minute." }, { status: 429, headers: retryHeaders(rl) });

  try {
    const r = await approveAndShip(id, adminId);
    if (r.result === "created") {
      if (r.moved) after(() => notifyStatusChange(id, { status: "packed", courier: r.courier || undefined, trackingNumber: r.awb }));
      return NextResponse.json({ ok: true, awb: r.awb, courier: r.courier, message: r.adopted ? `Attached the existing shipping number ${r.awb}. Nothing new was charged.` : `Shipping number ${r.awb} created${r.courier ? ` with ${r.courier}` : ""}.` }, { headers: NO_STORE });
    }
    if (r.result === "blocked") return NextResponse.json({ ok: false, error: r.reason }, { status: 409, headers: NO_STORE });
    if (r.result === "review") return NextResponse.json({ ok: false, held: true, error: r.reason }, { status: 202, headers: NO_STORE });
    return NextResponse.json({ ok: false, error: r.reason }, { status: 502, headers: NO_STORE });
  } catch (e) {
    console.error("[admin/orders/ship] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong. Check the order's ShipMaxx card before trying again." }, { status: 500, headers: NO_STORE });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
