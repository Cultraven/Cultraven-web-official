/**
 * ShipMaxx return (reverse) orders, only the endpoints in the docs: POST /returns/create, GET /returns, GET /returns/{id},
 * POST /returns/{id}/ship, GET /returns/{id}/track. The request is built from OUR saved order, never from the customer.
 */
import { z } from "zod";
import { ITEM_WEIGHT_KG } from "@/lib/shipping";
import { SHIPMAXX_LIMITS } from "./limits";
import { ShipmaxxError } from "./errors";
import { shipmaxx } from "./index";
import { paymentTypeOf, type PackageSize, type SourceOrder } from "./orders";

export interface ReturnSource extends SourceOrder { returnReason?: string; shipmaxx?: { orderId?: number; orderNumber?: string; awb?: string } }

const rupees = (paise: number) => Math.round(paise) / 100;
const clip = (s: string | undefined, n: number) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** What the return is worth, from the saved order (price x quantity of every item), in paise. */
export const returnValuePaise = (o: Pick<SourceOrder, "items">) => o.items.reduce((n, i) => n + i.pricePaise * i.quantity, 0);

/** null when fine, otherwise why a return pickup cannot be created for this order. */
export function returnBlocker(o: ReturnSource & { fulfillmentStatus: string; shipmaxxReturn?: { state?: string } }): string | null {
  if (o.fulfillmentStatus !== "return_requested") return "Only an order with a customer return request can get a return pickup.";
  if (!o.shipmaxx?.orderId || !o.shipmaxx.orderNumber) return "This order was not shipped through ShipMaxx, so ShipMaxx cannot pick it up. Arrange the return yourself.";
  const st = o.shipmaxxReturn?.state ?? "none";
  if (st !== "none" && st !== "failed") return st === "review" ? "The return pickup needs a person to check ShipMaxx first." : "A return pickup already exists for this order.";
  const v = returnValuePaise(o);
  if (v <= 0) return "The return has no value.";
  if (v > SHIPMAXX_LIMITS.returnValueMaxRupees * 100) return `ShipMaxx only accepts returns up to ₹${SHIPMAXX_LIMITS.returnValueMaxRupees.toLocaleString("en-IN")}. Arrange this return yourself.`;
  return null;
}

/** Exactly the fields the docs list for POST /returns/create. */
export function buildReturnPayload(o: ReturnSource, ids: { warehouseId: number; channelId: number }, pkg: PackageSize) {
  const a = o.deliveryAddress;
  const pieces = o.items.reduce((n, i) => n + i.quantity, 0);
  return {
    original_order_number: o.shipmaxx!.orderNumber!,
    original_order_id: o.shipmaxx!.orderId!,
    channel_id: ids.channelId,
    pickup_name: clip(a.name, 100),
    pickup_phone: a.phone,
    ...(a.email ? { pickup_email: clip(a.email, 120) } : {}),
    pickup_address: clip([a.line1, a.line2].filter(Boolean).join(", "), 250),
    pickup_city: clip(a.city, 60),
    pickup_state: clip(a.state, 60),
    pickup_pincode: a.pincode,
    delivery_warehouse_id: ids.warehouseId,
    return_reason: clip(o.returnReason, 200) || "Customer return",
    payment_method: paymentTypeOf(o),
    total_price: rupees(returnValuePaise(o)),
    weight: Math.round(pieces * ITEM_WEIGHT_KG * 1000) / 1000,
    length: pkg.lengthCm,
    breadth: pkg.widthCm,
    height: Math.round(Math.max(1, pkg.heightCmPerPiece * pieces) * 100) / 100,
    products: o.items.map((i) => ({ title: clip(`${i.title} (${i.size})`, 150), sku: clip(i.sku, 100), quantity: i.quantity, price: rupees(i.pricePaise) })),
  };
}

const Created = z.object({ data: z.object({ return_order_id: z.coerce.number().int().positive() }) });
const One = z.object({ data: z.object({ return_order_id: z.coerce.number(), original_order_id: z.coerce.number().nullable().optional(), status: z.string().nullable().optional(), awb: z.union([z.string(), z.number()]).nullable().optional() }) });
const List = z.object({ data: z.array(z.object({ return_order_id: z.coerce.number(), original_order_id: z.coerce.number().nullable().optional(), status: z.string().nullable().optional(), awb: z.union([z.string(), z.number()]).nullable().optional() })) });
const Shipped = z.object({ data: z.object({ success: z.boolean(), awb: z.union([z.string(), z.number()]).nullable().optional(), carrier_name: z.string().nullable().optional() }) });
const Track = z.object({ data: z.object({ status: z.string().max(200), events: z.array(z.object({ status: z.string().max(200).nullable().optional() })).optional() }) });

export interface ReturnRecord { returnOrderId: number; originalOrderId: number | null; status: string; awb: string | null }
const toRecord = (d: { return_order_id: number; original_order_id?: number | null; status?: string | null; awb?: string | number | null }): ReturnRecord => ({ returnOrderId: d.return_order_id, originalOrderId: d.original_order_id ?? null, status: (d.status ?? "").toString(), awb: d.awb === null || d.awb === undefined || String(d.awb).trim() === "" ? null : String(d.awb).trim() });

type Req = typeof shipmaxx.request;
export async function createReturn(payload: ReturnType<typeof buildReturnPayload>, request: Req = shipmaxx.request): Promise<{ returnOrderId: number }> {
  const r = await request({ method: "POST", path: "/returns/create", kind: "write", json: payload });
  const p = Created.safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx answered, but not with a return order id.", { status: r.status, outcomeUnknown: true });
  return { returnOrderId: p.data.data.return_order_id };
}
export async function getReturn(id: number, request: Req = shipmaxx.request): Promise<ReturnRecord> {
  const r = await request({ path: `/returns/${id}`, kind: "read" });
  const p = One.safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx sent a return order we could not read.", { status: r.status });
  return toRecord(p.data.data);
}
/** The return orders ShipMaxx holds for one of OUR orders (documented filter original_order_id): the safe way to find out whether a create went through. */
export async function findReturnsFor(shipmaxxOrderId: number, request: Req = shipmaxx.request): Promise<ReturnRecord[]> {
  const r = await request({ path: "/returns", query: { original_order_id: shipmaxxOrderId, limit: 20 }, kind: "read" });
  const p = List.safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx sent a return list we could not read.", { status: r.status });
  return p.data.data.map(toRecord).filter((x) => x.originalOrderId === null || x.originalOrderId === shipmaxxOrderId);
}
export async function shipReturn(id: number, body: { carrierVariantId: number; weight: number; length: number; breadth: number; height: number }, request: Req = shipmaxx.request): Promise<{ awb: string; courier: string }> {
  const r = await request({ method: "POST", path: `/returns/${id}/ship`, kind: "write", json: { carrier_variant_id: body.carrierVariantId, weight: body.weight, length: body.length, breadth: body.breadth, height: body.height } });
  const p = Shipped.safeParse(r.data);
  const awb = p.success && p.data.data.awb !== null && p.data.data.awb !== undefined ? String(p.data.data.awb).trim() : "";
  if (!p.success || p.data.data.success !== true || !/^[A-Za-z0-9\-_/]{4,60}$/.test(awb)) throw new ShipmaxxError("bad_response", "ShipMaxx's answer did not clearly say the return shipment was created.", { status: r.status, outcomeUnknown: true });
  return { awb, courier: (p.data.data.carrier_name ?? "").trim().slice(0, 80) };
}
export async function trackReturn(id: number, request: Req = shipmaxx.request): Promise<{ status: string }> {
  const r = await request({ path: `/returns/${id}/track`, kind: "read" });
  const p = Track.safeParse(r.data);
  if (!p.success) throw new ShipmaxxError("bad_response", "ShipMaxx sent return tracking we could not read.", { status: r.status });
  return { status: p.data.data.status.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) };
}
