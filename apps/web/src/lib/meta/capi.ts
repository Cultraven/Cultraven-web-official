/**
 * Meta Conversions API (server side).
 *
 * The access token (META_CAPI_ACCESS_TOKEN) only ever exists here, on the server.
 * Optional: META_TEST_EVENT_CODE sends everything to Events Manager -> Test events instead of live data.
 *
 * Customer details are hashed (SHA-256) exactly as Meta requires before they leave the server. Nothing is sent for a
 * visitor who did not accept the cookie banner.
 */
import crypto from "crypto";
import { connectToDatabase } from "@/lib/db";
import { Order } from "@/lib/models/Order";
import { siteUrl } from "@/lib/site-url";
import { META_PIXEL_ID, META_CURRENCY, metaContentId, rupees, type MetaCustomData, type MetaEventName } from "./config";

const GRAPH_VERSION = (process.env.META_GRAPH_VERSION ?? "").trim() || "v23.0";

export const capiConfigured = () => !!process.env.META_CAPI_ACCESS_TOKEN?.trim();

// ── hashing / normalising (Meta's rules) ────────────────────────────────────────────────────

const sha = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
const clean = (v: unknown) => String(v ?? "").trim().toLowerCase();

export const hashEmail = (e?: string) => (clean(e) && /^[^\s@]+@[^\s@]+$/.test(clean(e)) ? sha(clean(e)) : undefined);
/** Indian mobile: digits only with the country code, e.g. 9876543210 -> 919876543210. */
export const hashPhone = (p?: string) => {
  const d = String(p ?? "").replace(/\D/g, "").replace(/^0+/, "");
  const full = d.length === 10 ? `91${d}` : d;
  return full.length >= 11 && full.length <= 15 ? sha(full) : undefined;
};
const hashText = (v?: string) => (clean(v) ? sha(clean(v)) : undefined);
const hashLetters = (v?: string) => { const x = clean(v).replace(/[^a-z]/g, ""); return x ? sha(x) : undefined; };
const hashDigits = (v?: string) => { const x = String(v ?? "").replace(/\D/g, ""); return x ? sha(x) : undefined; };

export interface UserInput {
  email?: string; phone?: string; firstName?: string; lastName?: string; city?: string; state?: string; zip?: string; userId?: string;
  ip?: string; userAgent?: string; fbp?: string; fbc?: string;
}

export function buildUserData(u: UserInput): Record<string, unknown> {
  const d: Record<string, unknown> = {
    em: hashEmail(u.email) && [hashEmail(u.email)],
    ph: hashPhone(u.phone) && [hashPhone(u.phone)],
    fn: hashLetters(u.firstName) && [hashLetters(u.firstName)],
    ln: hashLetters(u.lastName) && [hashLetters(u.lastName)],
    ct: hashLetters(u.city) && [hashLetters(u.city)],
    st: hashLetters(u.state) && [hashLetters(u.state)],
    zp: hashDigits(u.zip) && [hashDigits(u.zip)],
    country: [sha("in")],
    external_id: hashText(u.userId) && [hashText(u.userId)],
    client_ip_address: u.ip && u.ip !== "unknown" ? u.ip : undefined,
    client_user_agent: u.userAgent ? u.userAgent.slice(0, 500) : undefined,
    fbp: /^fb\.\d\.\d+\.\d+$/.test(u.fbp ?? "") ? u.fbp : undefined,
    fbc: /^fb\.\d\.\d+\.[A-Za-z0-9_-]+$/.test(u.fbc ?? "") ? u.fbc : undefined,
  };
  for (const k of Object.keys(d)) if (!d[k]) delete d[k];
  return d;
}

// ── sending ─────────────────────────────────────────────────────────────────────────────────

export interface CapiEvent {
  event_name: MetaEventName;
  event_time: number;
  event_id: string;
  event_source_url?: string;
  action_source: "website";
  user_data: Record<string, unknown>;
  custom_data?: MetaCustomData;
}

export async function sendToMeta(events: CapiEvent[]): Promise<{ ok: boolean; reason?: string }> {
  const token = process.env.META_CAPI_ACCESS_TOKEN?.trim();
  if (!token) return { ok: false, reason: "META_CAPI_ACCESS_TOKEN is not set" };
  const test = process.env.META_TEST_EVENT_CODE?.trim();
  try {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${META_PIXEL_ID}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: events, access_token: token, ...(test ? { test_event_code: test } : {}) }),
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) return { ok: true };
    const detail = await res.json().catch(() => ({}));
    const msg = String(detail?.error?.message ?? res.status).slice(0, 200);
    console.error(`[meta-capi] rejected (${res.status}): ${msg}`);
    return { ok: false, reason: msg };
  } catch (e) {
    console.error("[meta-capi] request failed:", e instanceof Error ? e.message : e);
    return { ok: false, reason: "network" };
  }
}

// ── custom data from the browser: only known fields, sane sizes ──────────────────────────────

const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v: unknown, max = 10_000_000) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 100) / 100 : undefined);

export function cleanCustomData(raw: unknown): MetaCustomData {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const out: MetaCustomData = {};
  const value = num(r.value); if (value !== undefined) { out.value = value; out.currency = META_CURRENCY; }
  if (Array.isArray(r.content_ids)) out.content_ids = r.content_ids.map((x: unknown) => str(x, 80)).filter(Boolean).slice(0, 50) as string[];
  if (Array.isArray(r.contents)) {
    const contents = r.contents.slice(0, 50).map((c: any) => ({ id: str(c?.id, 80), quantity: Math.min(Math.max(Math.floor(Number(c?.quantity)) || 1, 1), 99), item_price: num(c?.item_price) }))
      .filter((c: any) => c.id && c.item_price !== undefined) as { id: string; quantity: number; item_price: number }[];
    if (contents.length) { out.contents = contents; out.currency = META_CURRENCY; }
  }
  if (out.content_ids?.length || out.contents?.length) out.content_type = "product";
  out.content_name = str(r.content_name, 200);
  out.content_category = str(r.content_category, 100);
  out.search_string = str(r.search_string, 100);
  out.size = str(r.size, 40);
  out.color = str(r.color, 60);
  const items = Math.floor(Number(r.num_items)); if (Number.isFinite(items) && items > 0 && items <= 999) out.num_items = items;
  for (const k of Object.keys(out) as (keyof MetaCustomData)[]) if (out[k] === undefined) delete out[k];
  return out;
}

/** The page address must belong to this shop; anything else is replaced by the shop's home page. */
export function safeSourceUrl(url: unknown): string {
  const site = siteUrl();
  try {
    const u = new URL(String(url));
    if (u.origin === new URL(site).origin || /(^|\.)cultraven\.com$/i.test(u.hostname)) return u.origin + u.pathname + u.search.slice(0, 300);
  } catch { /* fall through */ }
  return site + "/";
}

// ── Purchase (built from the saved order, never from browser data) ─────────────────────────────

export const purchaseEventId = (orderId: string) => `purchase_${orderId}`;

const slugOfItem = (i: { sku?: string; size?: string }) => {
  const sku = String(i.sku ?? ""), size = String(i.size ?? "");
  return size && sku.endsWith(`-${size}`) ? sku.slice(0, -(size.length + 1)) : sku;
};

export function orderPurchaseData(o: { _id: unknown; items: any[]; totalPaise: number }): MetaCustomData {
  const contents = (o.items ?? []).map((i) => ({
    id: metaContentId({ productId: String(i.productId), slug: slugOfItem(i), size: i.size, color: i.color }),
    quantity: i.quantity,
    item_price: rupees(i.pricePaise),
  }));
  return {
    value: rupees(o.totalPaise),
    currency: META_CURRENCY,
    content_type: "product",
    content_ids: contents.map((c) => c.id),
    contents,
    num_items: (o.items ?? []).reduce((s, i) => s + (i.quantity || 0), 0),
    order_id: String(o._id),
  };
}

/**
 * Tell Meta about a confirmed order. Safe to call from every place an order can become confirmed (COD placed, Razorpay verify,
 * Razorpay webhook, repeated callbacks, page refreshes): an atomic flag on the order lets only the first caller through, and
 * Meta additionally drops a second copy because the event id is always purchase_<order id>.
 *
 * Confirmed means: Cash on Delivery order placed, or online payment verified by the server. Pending, failed and cancelled
 * payments never reach here.
 */
export async function sendPurchaseForOrder(orderId: string): Promise<"sent" | "skipped" | "failed"> {
  try {
    if (!capiConfigured()) return "skipped";
    await connectToDatabase();
    const o = (await Order.findOneAndUpdate(
      {
        _id: orderId,
        metaPurchaseSentAt: null,
        "tracking.consent": true,
        $or: [{ paymentMethod: "cod" }, { paymentStatus: "paid" }],
      },
      { $set: { metaPurchaseSentAt: new Date() } },
      { new: true },
    ).lean()) as any;
    if (!o) return "skipped"; // not confirmed, no consent, or already sent

    const t = o.tracking ?? {};
    const name = String(o.deliveryAddress?.name ?? "").trim().split(/\s+/);
    const event: CapiEvent = {
      event_name: "Purchase",
      event_time: Math.floor(Date.now() / 1000),
      event_id: purchaseEventId(String(o._id)),
      event_source_url: safeSourceUrl(t.sourceUrl || `${siteUrl()}/order-success`),
      action_source: "website",
      user_data: buildUserData({
        email: o.deliveryAddress?.email, phone: o.deliveryAddress?.phone, firstName: name[0], lastName: name.length > 1 ? name[name.length - 1] : "",
        city: o.deliveryAddress?.city, state: o.deliveryAddress?.state, zip: o.deliveryAddress?.pincode, userId: o.userId,
        ip: t.ip, userAgent: t.userAgent, fbp: t.fbp, fbc: t.fbc,
      }),
      custom_data: orderPurchaseData(o),
    };
    const r = await sendToMeta([event]);
    if (!r.ok) {
      // Give the order back so a later callback can try again (Meta drops a repeat of the same event id).
      await Order.updateOne({ _id: o._id }, { $set: { metaPurchaseSentAt: null } }).catch(() => {});
      return "failed";
    }
    return "sent";
  } catch (e) {
    console.error("[meta-capi] purchase failed:", e instanceof Error ? e.message : e);
    return "failed";
  }
}
