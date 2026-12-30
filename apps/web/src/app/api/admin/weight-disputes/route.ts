/** GET /api/admin/weight-disputes?status=1..6&search=&offset=   (admin only): weight disputes from ShipMaxx. */
import { NextRequest, NextResponse } from "next/server";
import { adminGuard } from "@/lib/shipmaxx/admin-guard";
import { ShipmaxxError } from "@/lib/shipmaxx/errors";
import { listDisputes } from "@/lib/shipmaxx/ndr";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(req: NextRequest) {
  const g = adminGuard(req, { change: false, bucket: "dispute-list", limit: 60 });
  if (g instanceof NextResponse) return g;
  const sp = req.nextUrl.searchParams;
  const num = (k: string) => { const n = Number(sp.get(k)); return Number.isInteger(n) && n >= 0 ? n : undefined; };
  try {
    const rows = await listDisputes({ status: num("status"), search: sp.get("search")?.trim() || undefined, offset: num("offset"), limit: 20 });
    return NextResponse.json({ rows }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof ShipmaxxError) return NextResponse.json({ error: `Could not read disputes from ShipMaxx (${e.kind}). Try again in a minute.` }, { status: 502, headers: NO_STORE });
    console.error("[admin/weight-disputes] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong." }, { status: 500, headers: NO_STORE });
  }
}
