/** Shapes an Order document for the signed-in customer (no internal fields) and validates order ids. */
import mongoose from "mongoose";
import { cancelEligibility, returnEligibility, buildTimeline, type HistoryEvent } from "@/lib/order-lifecycle";
import { orderNumber, type MailOrder } from "@/lib/email-templates";

/** True only for a canonical 24-hex ObjectId string. */
export const validId = (id: string) => typeof id === "string" && /^[a-f0-9]{24}$/i.test(id) && mongoose.isValidObjectId(id);

/**
 * The history a CUSTOMER may see. Internal steps (everything about ShipMaxx), internal actor ids and "[admin ...]" tags never leave the server.
 * Only status, note, time and who-kind (customer / team) are passed on.
 */
export function customerSafeHistory(raw: any[] | undefined): HistoryEvent[] {
  return (raw ?? [])
    .filter((h) => typeof h?.status === "string" && !h.status.startsWith("shipmaxx_"))
    .map((h) => ({ status: h.status, note: typeof h.note === "string" ? h.note.replace(/\s*\[admin [^\]]*\]/g, "").trim() || undefined : undefined, at: h.at, by: h.by }));
}

export function customerOrderView(o: any) {
  const history: HistoryEvent[] = customerSafeHistory(o.statusHistory);
  return {
    id: String(o._id),
    number: orderNumber(String(o._id)),
    createdAt: o.createdAt,
    status: o.fulfillmentStatus,
    paymentMethod: o.paymentMethod,
    paymentStatus: o.paymentStatus,
    items: (o.items ?? []).map((i: any) => ({ productId: i.productId, sku: i.sku, title: i.title, image: i.image, size: i.size, color: i.color ?? "", quantity: i.quantity, pricePaise: i.pricePaise })),
    subtotalPaise: o.subtotalPaise,
    discountPaise: o.discountPaise ?? 0,
    shippingPaise: o.shippingPaise ?? 0,
    codFeePaise: o.codFeePaise ?? 0,
    totalPaise: o.totalPaise,
    address: { name: o.deliveryAddress?.name, line1: o.deliveryAddress?.line1, line2: o.deliveryAddress?.line2 ?? "", city: o.deliveryAddress?.city, state: o.deliveryAddress?.state, pincode: o.deliveryAddress?.pincode, phone: o.deliveryAddress?.phone },
    tracking: { courier: o.courierName ?? "", number: o.trackingNumber ?? "", url: o.trackingUrl ?? "" },
    /** What the courier last reported (from our own copy, refreshed by the tracking job). Plain text only. */
    courierUpdates: o.shipmaxx?.awbState === "cancelled" ? null : courierUpdatesView(o.shipmaxx?.tracking),
    deliveredAt: o.deliveredAt ?? null,
    cancelReason: o.cancelReason ?? "",
    cancelRequested: !!o.cancelRequestedAt,
    cancelRequestReason: o.cancelRequestReason ?? "",
    returnReason: o.returnReason ?? "",
    timeline: buildTimeline({ fulfillmentStatus: o.fulfillmentStatus, createdAt: o.createdAt, statusHistory: history }),
    history: history.slice().reverse(),
    canCancel: cancelEligibility({ fulfillmentStatus: o.fulfillmentStatus, createdAt: o.createdAt, cancelRequestedAt: o.cancelRequestedAt }),
    canReturn: returnEligibility({ fulfillmentStatus: o.fulfillmentStatus, deliveredAt: o.deliveredAt }),
  };
}

/** Order → the shape the email + PDF builders use. */
export function toMailOrder(o: any): MailOrder & { razorpayPaymentId?: string } {
  return {
    id: String(o._id), createdAt: o.createdAt, paymentMethod: o.paymentMethod, paymentStatus: o.paymentStatus,
    items: o.items, subtotalPaise: o.subtotalPaise, discountPaise: o.discountPaise ?? 0, shippingPaise: o.shippingPaise ?? 0,
    codFeePaise: o.codFeePaise ?? 0, totalPaise: o.totalPaise, deliveryAddress: o.deliveryAddress, razorpayPaymentId: o.razorpayPaymentId,
  };
}

/** The courier's own words, cut down to plain text. React escapes it when shown; nothing from ShipMaxx is ever inserted as HTML. */
export function courierUpdatesView(t: any): { status: string; location: string; at: string | null; events: { status: string; location: string; at: string | null }[] } | null {
  if (!t || typeof t.status !== "string" || !t.status) return null;
  const clean = (v: unknown, n: number) => String(v ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
  const at = (v: unknown) => { const d = v ? new Date(v as any) : null; return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null; };
  return {
    status: clean(t.status, 80), location: clean(t.location, 80), at: at(t.at),
    events: (Array.isArray(t.events) ? t.events : []).slice(-15).reverse().map((e: any) => ({ status: clean(e?.status, 80), location: clean(e?.location, 80), at: at(e?.at) })).filter((e: any) => e.status),
  };
}
