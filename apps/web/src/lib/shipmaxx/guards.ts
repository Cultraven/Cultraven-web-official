/**
 * Keeps the old manual order screens from walking around the ShipMaxx steps (rules, section 7 and 8):
 *  - an order that lives at ShipMaxx cannot be marked shipped / out for delivery / delivered by hand before its shipping number exists
 *  - an order with a shipping number cannot simply be "cancelled": the number must be cancelled at ShipMaxx first (Step 5), or the
 *    wallet money is wasted and a courier may still come
 *  - a customer cannot cancel such an order on their own; it becomes a request the admin handles
 * Orders that never went to ShipMaxx behave exactly as before.
 */
export interface GuardOrder { shipmaxx?: { state?: string; orderId?: number; awb?: string; awbState?: string } | null }

export const hasShipmaxxOrder = (o: GuardOrder) => !!o.shipmaxx?.orderId;
/** A shipping number that is, or may be, ACTIVE (a cancelled one no longer counts). */
export const hasShippingNumber = (o: GuardOrder) => {
  const st = o.shipmaxx?.awbState;
  if (st === "cancelled") return false;
  return !!o.shipmaxx?.awb || st === "created" || st === "creating" || st === "cancelling" || st === "review";
};

const NEEDS_AWB: readonly string[] = ["shipped", "out_for_delivery", "delivered"];

/** A reason to refuse an ADMIN's status change, or null. */
export function adminMoveBlockedByShipmaxx(o: GuardOrder, to: string): string | null {
  if (hasShipmaxxOrder(o) && NEEDS_AWB.includes(to) && (!o.shipmaxx?.awb || o.shipmaxx?.awbState === "cancelled")) {
    return "This order is managed by ShipMaxx. Use 'Approve and ship' first; the shipping number must exist before it can be marked as shipped.";
  }
  if (to === "cancelled" && hasShippingNumber(o)) {
    return o.shipmaxx?.awbState === "creating" || o.shipmaxx?.awbState === "cancelling" || o.shipmaxx?.awbState === "review"
      ? "A shipping number is being created or needs checking at ShipMaxx. Sort that out before cancelling."
      : "This order already has a shipping number. Cancel it at ShipMaxx first, so the courier is stopped and the wallet is refunded.";
  }
  return null;
}

/** True when the customer's own "Cancel" must become a request for the admin (an AWB exists or may exist). */
export const customerCancelNeedsAdmin = (o: GuardOrder) => hasShippingNumber(o);

const STILL_ON_ITS_WAY: readonly string[] = ["processing", "confirmed", "packed", "on_hold", "shipped", "out_for_delivery", "delivery_failed"];
/** Refund bookkeeping must not run ahead of the courier: while a shipping number is active, "refunded" waits until it is cancelled. */
export function adminRefundBlockedByShipmaxx(o: GuardOrder & { fulfillmentStatus?: string }, paymentStatus: string): string | null {
  if (paymentStatus !== "refunded") return null;
  if (hasShippingNumber(o) && STILL_ON_ITS_WAY.includes(o.fulfillmentStatus ?? "")) return "This order still has an active shipping number. Cancel it at ShipMaxx first, then record the refund.";
  return null;
}
