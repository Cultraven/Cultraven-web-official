/**
 * Delivery and COD charges worked out from WHERE the parcel goes (Shiprocket rate card, Delhivery Surface 0.5 kg slabs),
 * plus a 10% cushion. ONE place: checkout (screen), the order route (what is really charged), policies and FAQ all read this.
 *
 * Rate card (INR, before the courier's 18% GST), base rate for the first 0.5 kg / extra rate per further 0.5 kg:
 *   within city 28.80 / 25.20 · within state 34.80 / 30.00 · metro to metro 38.40 / 34.80 · rest of India 43.20 / 39.60 · north east 57.60 / 50.40
 *   COD: flat 30, or 1.8% of the order value when that is more.
 * Customer charge = courier rate x 1.10, rounded UP to a whole rupee. (The GST on courier bills is the business's input credit; the
 * customer sees one tax-inclusive amount.) Free delivery from FREE_SHIPPING_THRESHOLD is decided in constants.ts and wins over everything here.
 */
import { FREE_SHIPPING_THRESHOLD } from "@/lib/constants";

export type ShippingZone = "within-city" | "within-state" | "metro" | "rest-of-india" | "north-east";

/** Where the parcels leave from. Indore is not one of the six metros, so "metro to metro" only applies if this changes. */
export const ORIGIN = { city: "Indore", state: "Madhya Pradesh", pincodePrefix: "452" } as const;
/** Our cushion on top of the courier's rate card (covers packing, re-attempts and rate changes). */
export const MARKUP_PERCENT = 10;
/** Weight of one piece when packed, in kg (client's figure: 1 piece = 250 g, 2 = 500 g, 3 = 750 g). A parcel is billed per 0.5 kg slab. */
export const ITEM_WEIGHT_KG = 0.25;
export const SLAB_KG = 0.5;

/** [first slab, each further slab] in paise. */
export const COURIER_RATES: Record<ShippingZone, readonly [number, number]> = {
  "within-city": [2880, 2520],
  "within-state": [3480, 3000],
  metro: [3840, 3480],
  "rest-of-india": [4320, 3960],
  "north-east": [5760, 5040],
};
export const COURIER_COD_FLAT = 3000; // paise
export const COURIER_COD_PERCENT_X10 = 18; // 1.8% in tenths of a percent

export const ZONE_LABEL: Record<ShippingZone, string> = {
  "within-city": "Within Indore",
  "within-state": "Rest of Madhya Pradesh",
  metro: "Metro to metro",
  "rest-of-india": "Rest of India",
  "north-east": "North East & Sikkim",
};

const METROS = new Set(["delhi", "new delhi", "mumbai", "bengaluru", "bangalore", "chennai", "kolkata", "hyderabad"]);
const NORTH_EAST = new Set(["arunachal pradesh", "assam", "manipur", "meghalaya", "mizoram", "nagaland", "tripura", "sikkim"]);
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

export interface ShipTo { city?: string; state?: string; pincode?: string }

export function shippingZone(to: ShipTo): ShippingZone {
  const city = norm(to.city), state = norm(to.state), pin = String(to.pincode ?? "").trim();
  if (NORTH_EAST.has(state)) return "north-east";
  if (city === norm(ORIGIN.city) || pin.startsWith(ORIGIN.pincodePrefix)) return state === norm(ORIGIN.state) || state === "" ? "within-city" : "rest-of-india"; // 452xxx outside MP cannot happen; belt and braces
  if (METROS.has(norm(ORIGIN.city)) && METROS.has(city)) return "metro";
  if (state === norm(ORIGIN.state)) return "within-state";
  return "rest-of-india";
}

/** Number of 0.5 kg billing slabs for this many pieces. */
/** `weightKg`: the BILLABLE weight (lib/shipmaxx/weight.ts). Without it the real weight of `quantity` pieces is used. */
export const slabsFor = (quantity: number, weightKg?: number): number => Math.max(1, Math.ceil(((weightKg ?? Math.max(1, Math.floor(quantity)) * ITEM_WEIGHT_KG)) / SLAB_KG - 1e-9));

/** courier cost in paise -> what the customer pays: +10%, rounded up to a whole rupee. */
export const withMarkup = (paise: number) => Math.ceil((paise * (100 + MARKUP_PERCENT)) / 10000) * 100;

/** Delivery fee in paise for this zone and parcel size (ignores the free-delivery rule). */
export function zoneFeePaise(zone: ShippingZone, quantity = 1, weightKg?: number): number {
  const [first, more] = COURIER_RATES[zone];
  return withMarkup(first + more * (slabsFor(quantity, weightKg) - 1));
}

/** What the customer is charged for delivery: nothing from the free-delivery line up, otherwise by place and parcel size. */
export function shippingFeePaise(input: { subtotalPaise: number; quantity: number; to: ShipTo; weightKg?: number }): number {
  if (input.subtotalPaise <= 0 || input.subtotalPaise >= FREE_SHIPPING_THRESHOLD) return 0;
  return zoneFeePaise(shippingZone(input.to), input.quantity, input.weightKg);
}

/** COD fee in paise. `payablePaise` = what the customer would pay before this fee (goods - coupon + delivery). */
export function codFeeFor(payablePaise: number): number {
  const percent = Math.round((Math.max(0, payablePaise) * COURIER_COD_PERCENT_X10) / 1000);
  return withMarkup(Math.max(COURIER_COD_FLAT, percent));
}

// ── words for pages, FAQ and the chat ──
// Delivery and COD fees are NOT written into policy pages, the FAQ or the chat any more (owner decision 2026-12-31):
// they depend on the pincode and ShipMaxx's live price, and are shown at checkout before the customer pays.
/** The delivery time we tell customers. An estimate, never a promise. ONE place; the pages, FAQ and chat all use it. */
export const DELIVERY_ESTIMATE = "5–8 business days";
/** The sentence used wherever the time is mentioned, so the 'not guaranteed' part is never forgotten. */
export const DELIVERY_ESTIMATE_SENTENCE = `Estimated delivery is ${DELIVERY_ESTIMATE} after dispatch, depending on your location. Remote locations can take longer than 8 days. This is an estimate, not a guarantee.`;
