/**
 * POST /api/admin/ndr/:ndrId/action   (admin only)   { action, notes?, awb?, confirmRto? }
 * reattempt | escalate | follow_up | rto. "rto" sends the parcel BACK to us and cannot be undone: it needs confirmRto:true.
 * The action and the admin are written on our order (found by shipping number) for the record.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonBody } from "@/lib/sanitize";
import { adminGuard } from "@/lib/shipmaxx/admin-guard";
import { ShipmaxxError } from "@/lib/shipmaxx/errors";
import { NDR_ACTIONS, ndrAction, recordOnOrder } from "@/lib/shipmaxx/ndr";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };
type Ctx = { params: Promise<{ ndrId: string }> };
const Body = z.object({ action: z.enum(NDR_ACTIONS), notes: z.string().trim().max(300).default(""), awb: z.string().regex(/^[A-Za-z0-9\-_/]{4,60}$/).optional(), confirmRto: z.boolean().optional() });

export async function POST(req: NextRequest, { params }: Ctx) {
  const g = adminGuard(req, { change: true, bucket: "ndr-action", limit: 30 });
  if (g instanceof NextResponse) return g;
  const { ndrId } = await params;
  if (!/^\d{1,12}$/.test(ndrId)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const parsed = await parseJsonBody(req, 2 * 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const b = Body.safeParse(parsed.data);
  if (!b.success) return NextResponse.json({ error: "Choose one of: reattempt, escalate, follow up, return to us." }, { status: 422 });
  if (b.data.action === "rto" && b.data.confirmRto !== true) return NextResponse.json({ error: "Returning the parcel to us cannot be undone. Please confirm." }, { status: 422 });
  try {
    const r = await ndrAction(ndrId, b.data.action, b.data.notes);
    await recordOnOrder({ awb: b.data.awb }, `ndr_${b.data.action}`, `Failed delivery ${ndrId}: ${b.data.action}${b.data.notes ? ` (${b.data.notes})` : ""}`, g.adminId);
    return NextResponse.json({ ok: true, message: r.message }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof ShipmaxxError) {
      if (e.outcomeUnknown) return NextResponse.json({ ok: false, held: true, error: "ShipMaxx did not confirm the action. It may have been recorded: reload the list and check before trying again." }, { status: 202, headers: NO_STORE });
      return NextResponse.json({ ok: false, error: `ShipMaxx refused: ${e.detail || e.message}` }, { status: e.kind === "not_found" ? 404 : 502, headers: NO_STORE });
    }
    console.error("[admin/ndr/action] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong." }, { status: 500, headers: NO_STORE });
  }
}
