/**
 * POST /api/razorpay/create-order
 *
 * Creates a Razorpay order server-side.
 * Called from the checkout page when user clicks "Place Order".
 *
 * Security rules followed:
 * - Rule 5: No secrets in client bundle — key_secret lives only here
 * - Rule 4: Zod validates all input
 * - Rule 16: Rate limited per IP
 * - Rule 19: Strict headers via next.config
 *
 * Returns: { orderId, amount, currency, keyId } — keyId is PUBLIC safe to send to client.
 */

import { NextRequest, NextResponse, after } from "next/server";
import { notifyOrderPlaced } from "@/lib/order-notify";
import { z } from "zod";
import { NameField, MobileField, CheckoutAddress } from "@/lib/address-schema";
import { summarizeZodError } from "@/lib/address-api";
import { FREE_SIZE, effectiveSizes, normalizeSizeOptions, priceForSize, sizeAvailability, lineTotal } from "@/lib/size-pricing";
import { releaseSizeStock, reserveSizeStock, type StockLine } from "@/lib/inventory";
import { getRazorpayConfigAsync, type RazorpayConfig } from "@/lib/razorpay";
import { clientIp, isSameOrigin, parseJsonBody, rateLimit, retryHeaders } from "@/lib/sanitize";
import Razorpay from "razorpay";
import { connectToDatabase } from "@/lib/db";
import { Order } from "@/lib/models/Order";
import { Product } from "@/lib/models/Product";
import { currentCustomer } from "@/lib/customer-auth";
import { validateCoupon } from "@/lib/promotion-service";
import { COD_MAX_LIMIT, COD_MAX_LABEL, MAX_QTY_PER_LINE } from "@/lib/constants";
import { resolveDelivery } from "@/lib/delivery-quote";
import { codBlockReason } from "@/lib/cod-rules";
import { triggerShipmaxxSync } from "@/lib/shipmaxx/order-sync";
import { OtpError, checkCodToken, consumeCodToken, releaseCodToken } from "@/lib/cod-otp";
import { imagesForColor } from "@/lib/color-images";
import { sendPurchaseForOrder } from "@/lib/meta/capi";

export const maxDuration = 30; // email is sent after the response: leave room for a slow mail server

// ── Zod schema ────────────────────────────────────────────────────────────────
const BodySchema = z.object({
  items: z.array(z.object({
    slug: z.string().min(1).max(200),
    quantity: z.number().int().min(1).max(MAX_QTY_PER_LINE),
    size: z.string().max(40).optional(),
    color: z.string().max(60).optional(),
  })).min(1, "Cart is empty").max(50),
  receipt: z.string().trim().max(40).optional(),
  name: NameField, // India address rules shared with the checkout form: lib/address-validation (+ lib/address-schema)
  email: z.string().email().max(200),
  phone: MobileField, // 10-digit Indian mobile, not a fake pattern; +91 / 0 prefixes normalised
  address: CheckoutAddress, // line1/line2/city/state/pincode; pincode prefix must belong to the chosen state (else 422)
  paymentMethod: z.enum(["razorpay", "cod"]).default("razorpay"),
  couponCode: z.string().max(40).optional(),
  /** Cash on Delivery only: the proof from /api/cod/otp/verify (the customer typed the code we emailed). */
  codToken: z.string().max(600).optional(),
  idempotencyKey: z.string().min(8).max(80).regex(/^[A-Za-z0-9_-]+$/).optional(),
  /** Meta tracking: only present when the shopper accepted the cookie banner. */
  tracking: z.object({
    consent: z.literal(true),
    fbp: z.string().max(100).optional(),
    fbc: z.string().max(400).optional(),
    sourceUrl: z.string().max(500).optional(),
  }).optional(),
});

// ── Rate limiting (in-memory sliding window; production on several instances: use Upstash Redis) ──
const RATE_LIMIT = 10; // 10 order attempts per IP per hour
const WINDOW_MS = 60 * 60 * 1000;

// ── Razorpay client (server-only) ─────────────────────────────────────────────
function getRazorpayClient(cfg: RazorpayConfig): Razorpay {
  return new Razorpay({ key_id: cfg.keyId, key_secret: cfg.keySecret });
}

/** The colour is only a label for the packer: keep it only when the product really has that colour ("Default" = none chosen). */
function allowedColor(doc: any, wanted?: string): string {
  const w = (wanted ?? "").trim();
  if (!w) return "";
  if (/^default$/i.test(w)) return "Default";
  const hit = (doc.colors ?? []).find((c: any) => String(c?.label ?? "").toLowerCase() === w.toLowerCase());
  return hit ? String(hit.label) : "";
}

export async function POST(req: NextRequest) {
  // CSRF defence in depth (the session cookie is also SameSite=Lax)
  if (!isSameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  // Checkout is for signed-in customers only (the page enforces it); the API must not accept anonymous "guest" orders either.
  const customer = await currentCustomer(req);
  if (!customer) return NextResponse.json({ error: "Please sign in to place your order.", code: "LOGIN_REQUIRED" }, { status: 401 });

  // Rate limiting
  const ip = clientIp(req);
  const rl = rateLimit(`create-order:${ip}`, RATE_LIMIT, WINDOW_MS);
  if (!rl.ok) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429, headers: retryHeaders(rl) });
  }

  // Parse body safely: size cap, JSON only, no $-operator / prototype keys
  const parsedBody = await parseJsonBody(req, 32 * 1024);
  if (!parsedBody.ok) return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
  const body = parsedBody.data;

  // Validate
  const result = BodySchema.safeParse(body);
  if (!result.success) {
    // `error` is a plain-English reason (e.g. "Pincode 452002 belongs to Madhya Pradesh, not Karnataka"); `issues` is keyed by field path.
    return NextResponse.json(summarizeZodError(result.error), { status: 422 });
  }

  const { receipt, name, email, phone, items, address, paymentMethod, idempotencyKey } = result.data;
  const couponCode = result.data.couponCode?.trim() || undefined; // a blank/whitespace coupon box means "no coupon"
  // Never trust client-supplied identity or currency: the owner comes from the signed session, the currency is fixed.
  const userId = customer.userId;
  const currency = "INR";

  // The confirmation email goes to this address: stop one address being flooded with orders (email bombing).
  if (!rateLimit(`create-order-email:${email.toLowerCase()}`, 10, WINDOW_MS).ok) {
    return NextResponse.json({ error: "Too many orders for this email address. Please try again later." }, { status: 429 });
  }

  // Online payment needs the Razorpay keys (admin-saved or .env; placeholders count as missing) AND the admin
  // "Enable online payments" switch ON. COD never does.
  const razorpayConfig = paymentMethod === "cod" ? null : await getRazorpayConfigAsync();
  if (paymentMethod !== "cod" && !razorpayConfig) {
    return NextResponse.json(
      { error: "Online payments are not available right now. Please choose Cash on Delivery.", code: "PAYMENTS_NOT_CONFIGURED" },
      { status: 503 }
    );
  }

  try {
    await connectToDatabase();

    // A repeated submit (double-click, retry, reload) returns the order already created for this attempt.
    if (idempotencyKey && userId !== "guest") {
      const prior = (await Order.findOne({ userId, idempotencyKey }).select("_id paymentMethod").lean()) as any;
      if (prior) return NextResponse.json({ orderId: String(prior._id), duplicate: true }, { status: 200 });
    }

    // 1. Load prices from catalogue
    const slugs = Array.from(new Set(items.map((i) => i.slug)));
    const dbProducts = await Product.find({ slug: { $in: slugs } });
    if (dbProducts.length !== slugs.length) {
      // Some products were deleted or are unknown
      return NextResponse.json({ error: "Some items in your cart are invalid or out of stock" }, { status: 400 });
    }

    const productMap = new Map(dbProducts.map((p) => [p.slug, p]));

    // Sold-out pieces can't be bought, even from a stale cart or a crafted request.
    const soldOut = dbProducts.filter((p) => p.inStock === false).map((p) => p.title);
    if (soldOut.length) {
      return NextResponse.json({ error: `Sold out: ${soldOut.join(", ")}. Please remove it from your cart.`, code: "OUT_OF_STOCK" }, { status: 409 });
    }

    // 2. Compute subtotal from catalogue prices — per SIZE, never from the client — and check size + per-size stock
    let subtotalPaise = 0;
    const stockLines: StockLine[] = [];
    const bySlug = new Map<string, any>(dbProducts.map((p) => [p.slug, p.toObject()]));
    const finalItems: any[] = [];
    for (const item of items) {
      const doc = bySlug.get(item.slug)!;
      const size = (item.size || FREE_SIZE).trim();
      if (!effectiveSizes(doc.sizes).includes(size)) {
        return NextResponse.json({ error: `Size "${size}" isn't available for ${doc.title}. Please pick another size.`, code: "INVALID_SIZE" }, { status: 400 });
      }
      const opts = normalizeSizeOptions(doc.sizeOptions, doc.sizes);
      const av = sizeAvailability(opts, size, doc.inStock !== false);
      if (!av.available) {
        return NextResponse.json({ error: `${doc.title} (size ${size}) is sold out. Please remove it from your cart.`, code: "OUT_OF_STOCK" }, { status: 409 });
      }
      // Not enough left in this size? Say how many remain (before any pricing / payment-method rules).
      const wanted = items.filter((x) => x.slug === item.slug && (x.size || FREE_SIZE).trim() === size).reduce((n, x) => n + x.quantity, 0);
      if (av.remaining !== undefined && wanted > av.remaining) {
        return NextResponse.json({ error: `Only ${av.remaining} left in size ${size} of ${doc.title}. Please reduce the quantity.`, code: "OUT_OF_STOCK" }, { status: 409 });
      }
      const { pricePaise: price } = priceForSize(doc, opts, size);
      subtotalPaise += lineTotal(price, item.quantity);
      stockLines.push({ productId: String(doc._id), size, qty: item.quantity });
      finalItems.push({
        productId: String(doc._id),
        sku: `${doc.slug}-${size}`.slice(0, 120),
        title: doc.title,
        image: imagesForColor(doc.colorOptions, item.color)[0] || doc.image || (doc.images && doc.images[0]) || "", // the photo of the colour bought
        size,
        color: allowedColor(doc, item.color),
        quantity: item.quantity,
        pricePaise: price,
      });
    }

    // 3. Validate coupon and apply discount
    const promo = validateCoupon(couponCode, subtotalPaise);
    if (couponCode && !promo.isValid) {
      return NextResponse.json({ error: promo.error || "Invalid coupon" }, { status: 400 });
    }

    // 4. Compute shipping and COD fees
    // Delivery depends on WHERE it goes and how big the parcel is (lib/shipping.ts); free from the free-delivery line up.
    const pieces = items.reduce((s, i) => s + i.quantity, 0);
    // The server decides: can we deliver here (and COD?), what delivery costs. ShipMaxx answers when it is set up; otherwise the rate card.
    const delivery = await resolveDelivery({ to: address, subtotalPaise, discountPaise: promo.discountPaise, pieces, paymentMethod });
    if (!delivery.ok) return NextResponse.json({ error: delivery.error, code: delivery.code }, { status: 422 });
    const { shippingPaise, codFeePaise } = delivery;

    const amountPaise = subtotalPaise - promo.discountPaise + shippingPaise + codFeePaise;

    if (amountPaise < 100) {
      return NextResponse.json({ error: "Minimum order amount is ₹1" }, { status: 400 });
    }

    // Cash on Delivery has a maximum order value (lib/constants.ts)
    if (paymentMethod === "cod" && amountPaise > COD_MAX_LIMIT) {
      return NextResponse.json({ error: `Cash on Delivery is not available when the order total (including the COD fee) is above ${COD_MAX_LABEL}. Please pay online.` }, { status: 400 });
    }

    // Cash on Delivery: allowed for this phone number, and confirmed by the emailed code (single use).
    let codJti: string | undefined;
    if (paymentMethod === "cod") {
      const block = await codBlockReason(phone);
      if (block) return NextResponse.json({ error: block.error, code: block.code }, { status: 409 });
      try {
        codJti = (await checkCodToken(result.data.codToken, { userId, email, phone })).jti;
      } catch (e) {
        if (e instanceof OtpError) return NextResponse.json({ error: e.message, code: "COD_OTP_REQUIRED" }, { status: 403 });
        throw e;
      }
    }

    let razorpayOrderId = null;

    if (paymentMethod === "razorpay") {
      const razorpay = getRazorpayClient(razorpayConfig!);
      const order = await razorpay.orders.create({
        amount: amountPaise,
        currency,
        receipt: receipt ?? `rcpt_${Date.now()}`,
        notes: {
          customer_name: name,
          customer_email: email,
          customer_phone: phone,
        },
      });
      razorpayOrderId = order.id;
    }

    // Reserve per-size stock atomically (only sizes with a stock count set in the admin are tracked)
    const byId = new Map<string, any>([...bySlug.values()].map((d) => [String(d._id), d]));
    const isTracked = (l: StockLine) => {
      const d = byId.get(l.productId);
      return normalizeSizeOptions(d?.sizeOptions, d?.sizes).find((x) => x.size === l.size)?.stockCount !== undefined;
    };
    const reserved = await reserveSizeStock(stockLines, isTracked);
    if (!reserved.ok) {
      const t = byId.get(reserved.productId)?.title ?? "This item";
      return NextResponse.json({ error: reserved.remaining > 0 ? `Only ${reserved.remaining} left in size ${reserved.size} of ${t}. Please reduce the quantity.` : `${t} (size ${reserved.size}) just sold out.`, code: "OUT_OF_STOCK" }, { status: 409 });
    }

    // The code works for ONE order: use it up now (atomically). If something fails below, it is handed back.
    if (codJti && !(await consumeCodToken(codJti))) {
      await releaseSizeStock(reserved.reserved);
      return NextResponse.json({ error: "That code was already used. Please confirm your Cash on Delivery order again.", code: "COD_OTP_REQUIRED" }, { status: 403 });
    }

    // Create DB order
    let newOrder: any;
    try {
    newOrder = await Order.create({
      userId,
      stockReserved: reserved.reserved.length > 0,
      ...(idempotencyKey && userId !== "guest" ? { idempotencyKey } : {}),
      // Kept so the Purchase can be sent to Meta later from the server (online payments are confirmed in another request).
      ...(result.data.tracking ? { tracking: { consent: true, fbp: result.data.tracking.fbp, fbc: result.data.tracking.fbc, sourceUrl: result.data.tracking.sourceUrl, ip: ip === "unknown" ? undefined : ip, userAgent: (req.headers.get("user-agent") ?? "").slice(0, 500) } } : {}),
      items: finalItems,
      subtotalPaise,
      shippingPaise,
      discountPaise: promo.discountPaise,
      couponCode: promo.isValid ? promo.code : null,
      codFeePaise,
      totalPaise: amountPaise,
      deliveryAddress: {
        name,
        email,
        phone,
        line1: address.line1,
        line2: address.line2 || "",
        city: address.city,
        state: address.state,
        pincode: address.pincode,
      },
      shippingQuote: delivery.quote,
      ...(paymentMethod === "cod" ? { codVerifiedAt: new Date() } : {}),
      paymentMethod,
      // Omit entirely for COD: a stored null would collide on the unique razorpayOrderId index.
      ...(razorpayOrderId ? { razorpayOrderId } : {}),
      paymentStatus: paymentMethod === "cod" ? "pending" : "pending",
      fulfillmentStatus: "processing",
    });
    } catch (err) {
      await releaseSizeStock(reserved.reserved); // the order was not saved: give the units back
      if (codJti) await releaseCodToken(codJti).catch(() => undefined); // ...and the customer's code
      throw err;
    }

    if (paymentMethod === "cod") {
      // Emails go out after the response is sent; a mail failure can never fail or delay the order.
      after(() => notifyOrderPlaced(String(newOrder._id)));
      after(() => sendPurchaseForOrder(String(newOrder._id))); // a confirmed Cash on Delivery order is a purchase
      after(() => triggerShipmaxxSync(String(newOrder._id))); // confirmed by the emailed code: send it to ShipMaxx (only when switched on)
      return NextResponse.json({ orderId: newOrder._id }, { status: 200 });
    }

    // Return ONLY safe data to client
    return NextResponse.json(
      {
        orderId: razorpayOrderId,
        dbOrderId: newOrder._id,
        amount: amountPaise,
        currency,
        keyId: razorpayConfig?.keyId ?? "",
      },
      { status: 200 }
    );
  } catch (err) {
    // Don't leak internal error details
    console.error("[Razorpay/Order] create-order error:", err);
    return NextResponse.json(
      { error: "Failed to create order. Please try again." },
      { status: 500 }
    );
  }
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
