/**
 * Who may use Cash on Delivery (rules file, sections 2 and 6). Server only. Limits come from lib/shipmaxx/limits.ts (owner-approved).
 *   - at most N COD orders still on their way for one phone number
 *   - at most N COD orders from one phone number in 24 hours
 *   - a phone number whose COD parcels were refused (returned to us) N times is offered online payment only
 * The order VALUE limit (COD_MAX_LIMIT) is checked separately in the order route, next to the total.
 *
 * Not built yet: an admin "allow this phone anyway" override (the rules mention one). Tell me if you want it.
 */
import { Order } from "@/lib/models/Order";
import { connectToDatabase } from "@/lib/db";
import { LIMITS } from "@/lib/shipmaxx/limits";

/** COD orders that have not reached a final state. */
export const OPEN_ORDER_STATUSES = ["processing", "confirmed", "packed", "on_hold", "shipped", "out_for_delivery", "delivery_failed"] as const;
/** A COD parcel the customer did not take: the courier sent it back to us. */
export const REFUSED_STATUSES = ["rto"] as const;

export type CodBlock = { code: "COD_LIMIT" | "COD_BLOCKED"; error: string };
export type Counter = (filter: Record<string, unknown>) => Promise<number>;

const defaultCounter: Counter = async (filter) => { await connectToDatabase(); return Order.countDocuments(filter); };

export async function codBlockReason(phone: string, opts: { count?: Counter; now?: () => Date } = {}): Promise<CodBlock | null> {
  const count = opts.count ?? defaultCounter;
  const now = (opts.now ?? (() => new Date()))();
  const base = { paymentMethod: "cod", "deliveryAddress.phone": phone };

  const refused = await count({ ...base, fulfillmentStatus: { $in: [...REFUSED_STATUSES] } });
  if (refused >= LIMITS.codBlockAfterRefusedDeliveries()) {
    return { code: "COD_BLOCKED", error: "Cash on Delivery isn't available for this phone number because earlier parcels were not accepted. Please pay online." };
  }
  const open = await count({ ...base, fulfillmentStatus: { $in: [...OPEN_ORDER_STATUSES] } });
  if (open >= LIMITS.codMaxOpenOrdersPerPhone()) {
    return { code: "COD_LIMIT", error: `You already have ${open} Cash on Delivery orders on the way. Please wait for them to arrive, or pay online.` };
  }
  const today = await count({ ...base, createdAt: { $gte: new Date(now.getTime() - 24 * 3_600_000) } });
  if (today >= LIMITS.codMaxOrdersPerPhonePerDay()) {
    return { code: "COD_LIMIT", error: "You've reached today's limit for Cash on Delivery orders. Please try again tomorrow, or pay online." };
  }
  return null;
}
