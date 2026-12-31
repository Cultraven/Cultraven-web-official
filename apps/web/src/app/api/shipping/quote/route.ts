/**
 * POST /api/shipping/quote
 *
 * What checkout shows before the customer pays: can we deliver to this pincode, is COD possible there, what delivery costs.
 * DISPLAY ONLY. The order route (create-order) asks the same code again and its answer is the one charged.
 *
 * Rules kept (SHIPMAXX_SECURITY_RULES.md): signed-in customers only, same-origin only, rate limited (every quote can cost a ShipMaxx
 * call and ShipMaxx allows only 2 per second for the whole company), the browser sends items + address, never a price:
 * the subtotal is worked out here from the catalogue.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { connectToDatabase } from "@/lib/db";
import { Product } from "@/lib/models/Product";
import { currentCustomer } from "@/lib/customer-auth";
import { resolveDelivery } from "@/lib/delivery-quote";
import { validateCoupon } from "@/lib/promotion-service";
import { FREE_SIZE, effectiveSizes, lineTotal, normalizeSizeOptions, priceForSize } from "@/lib/size-pricing";
import { clientIp, isSameOrigin, parseJsonBody, rateLimit, retryHeaders } from "@/lib/sanitize";
import { PINCODE_RE } from "@/lib/address-validation";
import { MAX_QTY_PER_LINE } from "@/lib/constants";

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "no-store" };

const Body = z.object({
  pincode: z.string().regex(PINCODE_RE),
  city: z.string().trim().max(60).default(""),
  state: z.string().trim().max(60).default(""),
  items: z.array(z.object({ slug: z.string().min(1).max(200), quantity: z.number().int().min(1).max(MAX_QTY_PER_LINE), size: z.string().max(40).optional() })).min(1).max(50),
  paymentMethod: z.enum(["razorpay", "cod"]).default("cod"),
  couponCode: z.string().max(40).optional(),
});

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const me = await currentCustomer(req);
  if (!me) return NextResponse.json({ error: "Please sign in." }, { status: 401 });

  const rl = rateLimit(`ship-quote:${me.userId}`, 40, 10 * 60_000);
  const rlIp = rateLimit(`ship-quote-ip:${clientIp(req)}`, 120, 10 * 60_000);
  if (!rl.ok || !rlIp.ok) return NextResponse.json({ error: "Too many requests" }, { status: 429, headers: retryHeaders(rl.ok ? rlIp : rl) });

  const parsedBody = await parseJsonBody(req, 16 * 1024);
  if (!parsedBody.ok) return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  const p = Body.safeParse(parsedBody.data);
  if (!p.success) return NextResponse.json({ error: "Check the pincode and items." }, { status: 422 });
  const { pincode, city, state, items, paymentMethod } = p.data;
  const couponCode = p.data.couponCode?.trim() || undefined;

  try {
    await connectToDatabase();
    const slugs = Array.from(new Set(items.map((i) => i.slug)));
    const docs = (await Product.find({ slug: { $in: slugs } }).lean()) as any[];
    if (docs.length !== slugs.length) return NextResponse.json({ error: "Some items in your cart are no longer available." }, { status: 400 });
    const bySlug = new Map(docs.map((d) => [d.slug, d]));

    let subtotalPaise = 0;
    for (const i of items) {
      const doc = bySlug.get(i.slug)!;
      const size = (i.size || FREE_SIZE).trim();
      if (!effectiveSizes(doc.sizes).includes(size)) return NextResponse.json({ error: `Size "${size}" isn't available for ${doc.title}.` }, { status: 400 });
      subtotalPaise += lineTotal(priceForSize(doc, normalizeSizeOptions(doc.sizeOptions, doc.sizes), size).pricePaise, i.quantity);
    }
    const promo = validateCoupon(couponCode, subtotalPaise);
    const discountPaise = couponCode && promo.isValid ? promo.discountPaise : 0;
    const pieces = items.reduce((n, i) => n + i.quantity, 0);

    const r = await resolveDelivery({ to: { city, state, pincode }, subtotalPaise, discountPaise, pieces, paymentMethod });
    if (!r.ok) return NextResponse.json({ ok: false, code: r.code, error: r.error }, { headers: NO_STORE });
    return NextResponse.json({ ok: true, shippingPaise: r.shippingPaise, codFeePaise: r.codFeePaise, codAvailable: r.codAvailable, etaDays: r.etaDays, source: r.quote.charged }, { headers: NO_STORE });
  } catch (e) {
    console.error("[shipping/quote] failed:", e instanceof Error ? e.message : e);
    // The page keeps its own estimate; the order route still decides the real charge.
    return NextResponse.json({ error: "Could not check delivery right now." }, { status: 503 });
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
