/**
 * ONE place that decides: can we deliver here, what does delivery cost, is Cash on Delivery possible, and what do we record.
 * Used by the order route (the real charge) and by /api/shipping/quote (what checkout shows). Server only.
 *
 * Delivery FEE source (owner's choice, 2026-12-30 "use ShipMaxx rates", confirmed 2026-12-31 "update the prices on the basis of ShipMaxx"):
 *   default                          customer pays ShipMaxx's rate for the CHEAPEST serviceable courier (+ our 10% cushion, rounded up),
 *                                    free from the free-delivery line; COD fee = ShipMaxx's COD surcharge (+ cushion), never below the rate-card COD fee
 *   SHIPPING_FEE_SOURCE=rate-card    the fixed fees in lib/shipping.ts (also the automatic fallback whenever ShipMaxx gives no price)
 * Either way the ShipMaxx quote is saved on the order, so the two can be compared on real orders.
 *
 * Deliverability (yes/no, and COD yes/no) comes from ShipMaxx whenever it is set up and answering. When it is not set up or
 * not reachable we fall back to today's behaviour (rate card, deliverable) so a ShipMaxx outage never stops orders;
 * the admin re-checks before creating the AWB (Step 4).
 */
import { FREE_SHIPPING_THRESHOLD } from "@/lib/constants";
import { codFeeFor, shippingFeePaise, withMarkup, type ShipTo } from "@/lib/shipping";
import { quoteDelivery, weightKgFor, type QuoteResult } from "@/lib/shipmaxx/serviceability";

export type FeeSource = "rate-card" | "shipmaxx";
export const feeSource = (env: NodeJS.ProcessEnv = process.env): FeeSource => (env.SHIPPING_FEE_SOURCE === "rate-card" ? "rate-card" : "shipmaxx");

/** What we keep on the order about how delivery was priced. */
export interface ShippingQuoteRecord {
  /** Which number was charged to the customer. */
  charged: FeeSource;
  chargedPaise: number;
  rateCardPaise: number;
  /** ShipMaxx's own rate for the recommended carrier (paise), when we got one. */
  shipmaxxRatePaise?: number;
  courierName?: string;
  carrierId?: number;
  etaDays?: number;
  /** Why ShipMaxx was not used: "not_configured" | "error" | "bad_answer". */
  fallbackReason?: string;
  quotedAt: Date;
}

export interface ResolveInput {
  to: ShipTo & { pincode: string };
  subtotalPaise: number;
  discountPaise: number;
  pieces: number;
  paymentMethod: "cod" | "razorpay";
}

export type Resolved =
  | { ok: true; shippingPaise: number; codFeePaise: number; codAvailable: boolean; etaDays: number | null; quote: ShippingQuoteRecord }
  | { ok: false; code: "NOT_SERVICEABLE" | "COD_NOT_SERVICEABLE"; error: string };

export interface ResolveDeps {
  quote?: typeof quoteDelivery;
  source?: () => FeeSource;
  now?: () => Date;
}

export async function resolveDelivery(input: ResolveInput, deps: ResolveDeps = {}): Promise<Resolved> {
  const quote = deps.quote ?? quoteDelivery;
  const source = (deps.source ?? feeSource)();
  const goodsPaise = Math.max(0, input.subtotalPaise - input.discountPaise);
  const free = input.subtotalPaise <= 0 || input.subtotalPaise >= FREE_SHIPPING_THRESHOLD;
  // The fallback rate card is billed by the same billable weight ShipMaxx will use (real weight or volume, whichever is more).
  const rateCardPaise = shippingFeePaise({ subtotalPaise: input.subtotalPaise, quantity: input.pieces, to: input.to, weightKg: weightKgFor(input.pieces) });

  // Fee quote: always asked as prepaid (the COD fee is handled separately below, as before).
  const prepaid = await quote({ pincode: input.to.pincode, pieces: input.pieces, paymentType: "prepaid", valuePaise: goodsPaise });
  if (prepaid.status === "not_serviceable") {
    return { ok: false, code: "NOT_SERVICEABLE", error: `Sorry, we can't deliver to pincode ${input.to.pincode} yet. Please try another address.` };
  }

  // COD availability: ShipMaxx's own answer for this pincode (only asked when the customer chose COD).
  let codAvailable = true;
  let codRatePaise: number | null = null;
  if (input.paymentMethod === "cod" && prepaid.status === "ok") {
    const cod = await quote({ pincode: input.to.pincode, pieces: input.pieces, paymentType: "cod", valuePaise: goodsPaise });
    if (cod.status === "not_serviceable") codAvailable = false;
    else if (cod.status === "ok") codRatePaise = cod.ratePaise;
  }
  if (input.paymentMethod === "cod" && !codAvailable) {
    return { ok: false, code: "COD_NOT_SERVICEABLE", error: "Cash on Delivery isn't available for this pincode. Please pay online." };
  }

  const useShipmaxx = prepaid.status === "ok" && source === "shipmaxx";
  const shippingPaise = useShipmaxx ? (free ? 0 : withMarkup((prepaid as Extract<QuoteResult, { status: "ok" }>).ratePaise)) : rateCardPaise;
  let codFeePaise = input.paymentMethod === "cod" ? codFeeFor(goodsPaise + shippingPaise) : 0;
  // With ShipMaxx pricing, the COD fee also follows ShipMaxx's own COD surcharge (COD rate minus prepaid rate) + cushion. Never lower than
  // the rate-card COD fee, and ignored when the two quotes make no sense (no price, COD cheaper than prepaid).
  if (useShipmaxx && codFeePaise > 0 && codRatePaise !== null) {
    const surcharge = codRatePaise - (prepaid as Extract<QuoteResult, { status: "ok" }>).ratePaise;
    if (surcharge > 0) codFeePaise = Math.max(codFeePaise, withMarkup(surcharge));
  }

  const record: ShippingQuoteRecord = {
    charged: useShipmaxx ? "shipmaxx" : "rate-card",
    chargedPaise: shippingPaise,
    rateCardPaise,
    quotedAt: (deps.now ?? (() => new Date()))(),
    ...(prepaid.status === "ok"
      ? { shipmaxxRatePaise: prepaid.ratePaise, courierName: prepaid.courierName, carrierId: prepaid.carrierId, ...(prepaid.etaDays !== null ? { etaDays: prepaid.etaDays } : {}) }
      : { fallbackReason: prepaid.reason }),
  };
  return { ok: true, shippingPaise, codFeePaise, codAvailable, etaDays: prepaid.status === "ok" ? prepaid.etaDays : null, quote: record };
}
