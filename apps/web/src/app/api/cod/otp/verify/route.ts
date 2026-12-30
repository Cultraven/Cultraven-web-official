/**
 * POST /api/cod/otp/verify  { phone, code }
 * Checks the emailed code. On success returns a short-lived `codToken` that create-order accepts ONCE for this customer, email and phone.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { MobileField } from "@/lib/address-schema";
import { currentCustomer } from "@/lib/customer-auth";
import { OtpError, verifyOtp } from "@/lib/cod-otp";
import { isSameOrigin, parseJsonBody } from "@/lib/sanitize";

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "no-store" };
const Body = z.object({ phone: MobileField, code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code") });

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const me = await currentCustomer(req);
  if (!me || !me.email) return NextResponse.json({ error: "Please sign in to place your order.", code: "LOGIN_REQUIRED" }, { status: 401 });

  const parsed = await parseJsonBody(req, 2 * 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const p = Body.safeParse(parsed.data);
  if (!p.success) return NextResponse.json({ error: "Enter the 6-digit code from your email." }, { status: 422 });

  try {
    const { token } = await verifyOtp({ userId: me.userId, email: me.email, phone: p.data.phone }, p.data.code);
    return NextResponse.json({ verified: true, codToken: token }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof OtpError) return NextResponse.json({ error: e.message, code: e.code, triesLeft: e.triesLeft }, { status: e.code === "WRONG" || e.code === "NOT_FOUND" || e.code === "LOCKED" ? 400 : 429, headers: NO_STORE });
    console.error("[cod-otp/verify] failed:", e instanceof Error ? e.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500, headers: NO_STORE });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
