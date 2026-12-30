/**
 * POST /api/cod/otp/send  { phone }
 * Emails a 6-digit code to the signed-in customer's own email address, to confirm a Cash on Delivery order.
 * The code is never returned to the browser. Limits live in lib/cod-otp.ts (cooldown, per customer / phone / IP per hour).
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { MobileField } from "@/lib/address-schema";
import { currentCustomer } from "@/lib/customer-auth";
import { createOtp, OtpError } from "@/lib/cod-otp";
import { codOtpEmail } from "@/lib/email-templates";
import { sendMail } from "@/lib/mailer";
import { maskEmail } from "@/lib/mask-email";
import { siteUrl } from "@/lib/site-url";
import { LIMITS } from "@/lib/shipmaxx/limits";
import { clientIp, isSameOrigin, parseJsonBody } from "@/lib/sanitize";

export const dynamic = "force-dynamic";
export const maxDuration = 30;
const NO_STORE = { "Cache-Control": "no-store" };
const Body = z.object({ phone: MobileField });

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const me = await currentCustomer(req);
  if (!me || !me.email) return NextResponse.json({ error: "Please sign in to place your order.", code: "LOGIN_REQUIRED" }, { status: 401 });

  const parsed = await parseJsonBody(req, 2 * 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const p = Body.safeParse(parsed.data);
  if (!p.success) return NextResponse.json({ error: "Please check your mobile number." }, { status: 422 });

  try {
    const ip = clientIp(req);
    const { code, expiresAt } = await createOtp({ userId: me.userId, email: me.email, phone: p.data.phone }, ip === "unknown" ? "" : ip);
    const minutes = Math.round(LIMITS.otpExpiryMs() / 60_000);
    const mail = codOtpEmail({ firstName: "there", email: me.email, code, expiresMinutes: minutes, siteUrl: siteUrl() });
    const sent = await sendMail({ to: me.email, ...mail, kind: "cod-otp" });
    if (!sent.ok) return NextResponse.json({ error: "We couldn't email the code right now. Please try again, or pay online." }, { status: 503, headers: NO_STORE });
    return NextResponse.json({ sent: true, to: maskEmail(me.email), expiresInSec: Math.round((expiresAt.getTime() - Date.now()) / 1000) }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof OtpError) return NextResponse.json({ error: e.message, code: e.code, retryAfterSec: e.retryAfterSec }, { status: 429, headers: { ...NO_STORE, "Retry-After": String(Math.max(1, e.retryAfterSec)) } });
    console.error("[cod-otp/send] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500, headers: NO_STORE });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
