/**
 * GET or POST /api/cron/track-shipments
 * The scheduled job that copies courier tracking from ShipMaxx into our database (customers read OUR copy).
 * Called by a scheduler (GitHub Actions or Vercel Cron) with the header  Authorization: Bearer <CRON_SECRET>.
 * No secret set = the job is OFF. A wrong or missing secret = 401 and nothing runs. The answer has counts only, no customer data.
 */
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { isShipmaxxConfigured } from "@/lib/shipmaxx/config";
import { runTrackingBatch } from "@/lib/shipmaxx/tracking";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
const NO_STORE = { "Cache-Control": "no-store" };

function authorised(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET ?? "";
  const given = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  if (secret.length < 24 || !given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

async function run(req: NextRequest) {
  if ((process.env.CRON_SECRET ?? "").length < 24) return NextResponse.json({ error: "The tracking job is switched off (CRON_SECRET is not set)." }, { status: 503, headers: NO_STORE });
  if (!authorised(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  if (!isShipmaxxConfigured()) return NextResponse.json({ ok: true, skipped: "ShipMaxx is not set up" }, { headers: NO_STORE });
  try {
    const r = await runTrackingBatch();
    return NextResponse.json({ ok: true, ...r }, { headers: NO_STORE });
  } catch (e) {
    console.error("[cron/track-shipments] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "The tracking run failed." }, { status: 500, headers: NO_STORE });
  }
}

export const GET = run;
export const POST = run;
