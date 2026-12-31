/** The checks every admin ShipMaxx route starts with: admin login, same-origin for changes, ShipMaxx set up, a rate limit per admin. */
import { NextResponse } from "next/server";
import { getAdminUserId, isAdminRequest } from "@/lib/admin-auth";
import { isSameOrigin, rateLimit, retryHeaders } from "@/lib/sanitize";
import { isShipmaxxConfigured } from "./config";

export function adminGuard(req: Request, opts: { change: boolean; bucket: string; limit?: number }): { adminId: string } | NextResponse {
  if (!isAdminRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (opts.change && !isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!isShipmaxxConfigured()) return NextResponse.json({ error: "ShipMaxx is not set up on the server yet." }, { status: 503 });
  const adminId = getAdminUserId(req) ?? "unknown";
  const rl = rateLimit(`${opts.bucket}:${adminId}`, opts.limit ?? 30, 60_000);
  if (!rl.ok) return NextResponse.json({ error: "Too many attempts. Wait a minute." }, { status: 429, headers: retryHeaders(rl) });
  return { adminId };
}
