/**
 * POST /api/meta/event: the browser's copy of an event, forwarded to Meta's Conversions API with the same event id.
 *
 * Only the events in BROWSER_FORWARDED are accepted (never Purchase: that one is built from the saved order).
 * The shopper's IP, browser, _fbp/_fbc cookies and, when signed in, hashed email are added here on the server.
 */
import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import { BROWSER_FORWARDED, type MetaEventName } from "@/lib/meta/config";
import { buildUserData, capiConfigured, cleanCustomData, safeSourceUrl, sendToMeta } from "@/lib/meta/capi";
import { customerFromRequest } from "@/lib/customer-auth";
import { clientIp, isSameOrigin, parseJsonBody, rateLimit } from "@/lib/sanitize";

export const dynamic = "force-dynamic";

const Body = z.object({
  event: z.enum(BROWSER_FORWARDED as unknown as [MetaEventName, ...MetaEventName[]]),
  id: z.string().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/),
  url: z.string().max(1000).optional(),
  fbp: z.string().max(100).optional(),
  fbc: z.string().max(400).optional(),
  data: z.unknown().optional(),
});

function cookie(req: Request, name: string): string {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > -1 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ""; } }
  }
  return "";
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!capiConfigured()) return new NextResponse(null, { status: 204 }); // not set up yet: nothing to do, never an error for shoppers
  const ip = clientIp(req);
  if (!rateLimit(`meta-event:${ip}`, 120, 60_000).ok) return new NextResponse(null, { status: 204 });

  const parsed = await parseJsonBody(req, 8 * 1024);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
  const r = Body.safeParse(parsed.data);
  if (!r.success) return NextResponse.json({ error: "Invalid event" }, { status: 422 });
  const { event, id, url, fbp, fbc, data } = r.data;

  const me = customerFromRequest(req); // signature check only: no database round trip on every page view
  const user = buildUserData({
    email: me?.email, userId: me?.userId,
    ip, userAgent: req.headers.get("user-agent") ?? "",
    fbp: cookie(req, "_fbp") || fbp, fbc: cookie(req, "_fbc") || fbc,
  });

  after(() =>
    sendToMeta([{
      event_name: event,
      event_time: Math.floor(Date.now() / 1000),
      event_id: id,
      event_source_url: safeSourceUrl(url),
      action_source: "website",
      user_data: user,
      custom_data: cleanCustomData(data),
    }]).then(() => undefined),
  );
  return new NextResponse(null, { status: 204 });
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
