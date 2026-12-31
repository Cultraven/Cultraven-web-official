/**
 * ShipMaxx order calls: POST /orders/create and GET /orders/{order_id} (both from the docs), plus the pure functions that build the
 * request from OUR order and compare ShipMaxx's copy with ours. Pure parts are tested without any network.
 */
import { z } from "zod";
import { ITEM_WEIGHT_KG } from "@/lib/shipping";
import { getChannelId, getPickupAddressId } from "./config";
import { ShipmaxxError } from "./errors";
import { shipmaxx } from "./index";

/** The part of our order the ShipMaxx order is built from. */
export interface SourceOrder {
  _id: unknown;
  items: { sku: string; title: string; size: string; color?: string; pricePaise: number; quantity: number }[];
  discountPaise?: number;
  shippingPaise?: number;
  codFeePaise?: number;
  totalPaise: number;
  paymentMethod: "razorpay" | "cod";
  deliveryAddress: { name: string; email?: string; line1: string; line2?: string; city: string; state: string; pincode: string; phone: string };
}

export interface PackageSize { lengthCm: number; widthCm: number; heightCmPerPiece: number }

/** The parcel size comes from server settings (never from the browser). Missing = the order is held, nothing is guessed. */
export function getPackageSize(env: NodeJS.ProcessEnv = process.env): PackageSize {
  const read = (name: string) => { const n = Number(String(env[name] ?? "").trim()); return Number.isFinite(n) && n > 0 && n <= 200 ? n : null; };
  const lengthCm = read("SHIPMAXX_PACKAGE_LENGTH_CM"), widthCm = read("SHIPMAXX_PACKAGE_WIDTH_CM"), heightCmPerPiece = read("SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE");
  const missing = [!lengthCm && "SHIPMAXX_PACKAGE_LENGTH_CM", !widthCm && "SHIPMAXX_PACKAGE_WIDTH_CM", !heightCmPerPiece && "SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE"].filter(Boolean);
  if (missing.length) throw new ShipmaxxError("config", `Parcel size is not set up: ${missing.join(", ")}`);
  return { lengthCm: lengthCm!, widthCm: widthCm!, heightCmPerPiece: heightCmPerPiece! };
}

/** The order number we send. Unique: our short number plus the order's own id stamp, so no two orders can ever share it. */
export function shipmaxxOrderNumber(id: unknown): string {
  const hex = String(id).toLowerCase();
  return `CR-${hex.slice(-6).toUpperCase()}-${hex.slice(0, 8)}`;
}

const rupees = (paise: number) => Math.round(paise) / 100;
const clip = (s: string | undefined, n: number) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export const paymentTypeOf = (o: Pick<SourceOrder, "paymentMethod">): "prepaid" | "cod" => (o.paymentMethod === "cod" ? "cod" : "prepaid");

/** Exactly the fields the docs list for POST /orders/create. */
export function buildCreatePayload(o: SourceOrder, ids: { pickupAddressId: number; channelId: number }, pkg: PackageSize) {
  const pieces = o.items.reduce((n, i) => n + i.quantity, 0);
  const a = o.deliveryAddress;
  return {
    pickup_address_id: ids.pickupAddressId,
    channel_id: ids.channelId,
    payment_method: paymentTypeOf(o),
    order_number: shipmaxxOrderNumber(o._id),
    customer: {
      name: clip(a.name, 100),
      phone: a.phone,
      ...(a.email ? { email: clip(a.email, 120) } : {}),
      address: clip([a.line1, a.line2].filter(Boolean).join(", "), 250),
      pincode: a.pincode,
      city: clip(a.city, 60),
      state: clip(a.state, 60),
    },
    products: o.items.map((i) => ({
      sku: clip(i.sku, 100),
      name: clip(`${i.title} (${[i.size, i.color && !/^default$/i.test(i.color) ? i.color : ""].filter(Boolean).join(", ")})`, 150),
      price: rupees(i.pricePaise),
      quantity: i.quantity,
    })),
    package: {
      weight: Math.round(pieces * ITEM_WEIGHT_KG * 1000) / 1000,
      length: pkg.lengthCm,
      width: pkg.widthCm,
      height: Math.round(Math.max(1, pkg.heightCmPerPiece * pieces) * 100) / 100,
    },
    // ShipMaxx's order total, and so the cash a courier collects on a COD order, is products + shipping_charges - discount.
    // "other_charges" is NOT added to it (proved on the first live COD order, 2026-12-31: ShipMaxx showed Rs 1,332 for our Rs 1,371).
    // So the COD fee travels inside shipping_charges, and other_charges stays 0.
    other_charges: 0,
    total_discount: rupees(o.discountPaise ?? 0),
    shipping_charges: rupees((o.shippingPaise ?? 0) + (o.codFeePaise ?? 0)),
  };
}

const CreateAnswer = z.object({ data: z.object({ order_id: z.coerce.number().int().positive() }) });
const FetchedOrder = z.object({ data: z.object({ order: z.object({ order_id: z.coerce.number(), payment_method: z.string(), total_price: z.coerce.number(), awb: z.union([z.string(), z.number()]).nullable().optional() }), shipments: z.array(z.object({ tracking_number: z.union([z.string(), z.number()]).nullable().optional() })).optional() }) });

export async function createShipmaxxOrder(payload: ReturnType<typeof buildCreatePayload>, request: typeof shipmaxx.request = shipmaxx.request): Promise<{ orderId: number }> {
  const r = await request({ method: "POST", path: "/orders/create", kind: "write", json: payload });
  const p = CreateAnswer.safeParse(r.data);
  // The order may well exist even if the answer is odd: treat it as "outcome unknown", never as "not created".
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx answered, but not with an order id.", { status: r.status, outcomeUnknown: true });
  return { orderId: p.data.data.order_id };
}

export interface FetchedShipmaxxOrder { orderId: number; paymentMethod: string; totalPrice: number; /** The shipping number if ShipMaxx already has a shipment for this order. */ awb: string | null }
export async function fetchShipmaxxOrder(orderId: number, request: typeof shipmaxx.request = shipmaxx.request): Promise<FetchedShipmaxxOrder> {
  const r = await request({ path: `/orders/${orderId}`, kind: "read" });
  const p = FetchedOrder.safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx sent an order we could not read.", { status: r.status });
  const o = p.data.data.order;
  const awb = [o.awb, ...(p.data.data.shipments ?? []).map((x) => x.tracking_number)].map((v) => (v === null || v === undefined ? "" : String(v).trim())).find(Boolean) ?? null;
  return { orderId: o.order_id, paymentMethod: o.payment_method.trim().toLowerCase(), totalPrice: o.total_price, awb };
}

/** null when ShipMaxx's copy matches ours; otherwise what differs (for the admin). */
export function compareWithOurs(ours: Pick<SourceOrder, "totalPaise" | "paymentMethod">, theirs: FetchedShipmaxxOrder, expectedId?: number): string | null {
  const problems: string[] = [];
  if (expectedId !== undefined && theirs.orderId !== expectedId) problems.push(`order id ${theirs.orderId} is not ${expectedId}`);
  if (theirs.paymentMethod !== paymentTypeOf(ours)) problems.push(`payment type is "${theirs.paymentMethod}", ours is "${paymentTypeOf(ours)}"`);
  if (Math.abs(theirs.totalPrice * 100 - ours.totalPaise) > 0.5) problems.push(`total is ₹${theirs.totalPrice}, ours is ₹${ours.totalPaise / 100}`);
  return problems.length ? problems.join("; ") : null;
}

export { getChannelId, getPickupAddressId };
