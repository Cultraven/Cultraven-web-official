/**
 * POST /api/admin/orders/:id/track   (admin only)
 * "Check the courier now" for ONE order, without waiting for the scheduled job.
 */
import { NextRequest, NextResponse } from "next/server";
import { getAdminUserId, isAdminRequest } from "@/lib/admin-auth";
import { validId } from "@/lib/order-view";
import { isSameOrigin, rateLimit, retryHeaders } from "@/lib/sanitize";
import { isShipmaxxConfigured } from "@/lib/shipmaxx/config";
import { trackOne } from "@/lib/shipmaxx/tracking";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };
type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: NextRequest, { params }: Ctx) {
  if (!isAdminRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  if (!isShipmaxxConfigured()) return NextResponse.json({ error: "ShipMaxx is not set up on the server yet." }, { status: 503 });
  const rl = rateLimit(`track:${getAdminUserId(req) ?? "x"}`, 30, 60_000);
  if (!rl.ok) return NextResponse.json({ error: "Too many checks. Wait a minute." }, { status: 429, headers: retryHeaders(rl) });
  try {
    const r = await trackOne(id);
    if (r.result === "skipped") return NextResponse.json({ ok: false, error: `Nothing to check: ${r.reason}.` }, { status: 409, headers: NO_STORE });
    if (r.result === "error") return NextResponse.json({ ok: false, error: `Could not reach ShipMaxx right now (${r.reason}). Try again in a minute.` }, { status: 502, headers: NO_STORE });
    return NextResponse.json({ ok: true, status: r.status, moved: r.moved ?? null, message: r.moved ? `Courier says "${r.status}". The order moved to "${r.moved.replace(/_/g, " ")}" and the customer was told.` : `Courier says "${r.status}". The order status did not change.` }, { headers: NO_STORE });
  } catch (e) {
    console.error("[admin/orders/track] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong." }, { status: 500, headers: NO_STORE });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
