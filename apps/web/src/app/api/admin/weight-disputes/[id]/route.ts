/** GET /api/admin/weight-disputes/:id   (admin only): the timeline of one dispute. */
import { NextRequest, NextResponse } from "next/server";
import { adminGuard } from "@/lib/shipmaxx/admin-guard";
import { ShipmaxxError } from "@/lib/shipmaxx/errors";
import { disputeHistory } from "@/lib/shipmaxx/ndr";

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "no-store" };
type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, { params }: Ctx) {
  const g = adminGuard(req, { change: false, bucket: "dispute-history", limit: 60 });
  if (g instanceof NextResponse) return g;
  const { id } = await params;
  if (!/^\d{1,12}$/.test(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    return NextResponse.json({ history: await disputeHistory(Number(id)) }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof ShipmaxxError) return NextResponse.json({ error: `Could not read the dispute from ShipMaxx (${e.kind}).` }, { status: e.kind === "not_found" ? 404 : 502, headers: NO_STORE });
    return NextResponse.json({ error: "Something went wrong." }, { status: 500, headers: NO_STORE });
  }
}
