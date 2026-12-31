/**
 * POST /api/admin/weight-disputes/:id/accept   (admin only)   { confirmText: "ACCEPT", seenExtraCharge }
 * Accepting charges the ShipMaxx wallet and CANNOT be reversed. Two confirmations are required (typing ACCEPT, and the amount the admin
 * saw), and the dispute is read from ShipMaxx again: it must still be "New" with exactly that extra charge.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonBody } from "@/lib/sanitize";
import { adminGuard } from "@/lib/shipmaxx/admin-guard";
import { acceptDispute, recordOnOrder } from "@/lib/shipmaxx/ndr";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };
type Ctx = { params: Promise<{ id: string }> };
const Body = z.object({ confirmText: z.literal("ACCEPT"), seenExtraCharge: z.number().finite().min(0).max(1_000_000) });

export async function POST(req: NextRequest, { params }: Ctx) {
  const g = adminGuard(req, { change: true, bucket: "dispute-accept", limit: 10 });
  if (g instanceof NextResponse) return g;
  const { id } = await params;
  if (!/^\d{1,12}$/.test(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const parsed = await parseJsonBody(req, 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const b = Body.safeParse(parsed.data);
  if (!b.success) return NextResponse.json({ error: "To accept, type ACCEPT. This charges your wallet and cannot be undone." }, { status: 422 });
  try {
    const r = await acceptDispute(Number(id), b.data.seenExtraCharge, { record: (d, text) => recordOnOrder({ shipmaxxOrderId: d.orderId }, "dispute_accepted", text, g.adminId) });
    if (r.result === "accepted") return NextResponse.json({ ok: true, message: r.message }, { headers: NO_STORE });
    if (r.result === "blocked") return NextResponse.json({ ok: false, error: r.reason }, { status: 409, headers: NO_STORE });
    if (r.result === "review") return NextResponse.json({ ok: false, held: true, error: r.reason }, { status: 202, headers: NO_STORE });
    return NextResponse.json({ ok: false, error: r.reason }, { status: 502, headers: NO_STORE });
  } catch (e) {
    console.error("[admin/weight-disputes/accept] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong. Reload the list and check the dispute before trying again." }, { status: 500, headers: NO_STORE });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
