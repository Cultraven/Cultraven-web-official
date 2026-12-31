/**
 * "Can ShipMaxx deliver to this pincode, how much does it cost, how long does it take?"
 * Uses ONLY POST /shipping/serviceability from the ShipMaxx docs (a read: it creates and changes nothing).
 *
 * This function never throws. It answers one of three things:
 *   ok               a carrier can deliver; we know the rate and ETA of the recommended carrier
 *   not_serviceable  ShipMaxx answered and NO carrier can deliver (for this payment type)
 *   unavailable      ShipMaxx is not set up / not reachable / answered something odd -> the caller decides the fallback
 */
import { z } from "zod";
import { billableWeightKg, readBoxSize, type BoxSize } from "./weight";
import { getSourcePincode, isShipmaxxConfigured } from "./config";
import { ShipmaxxError, maskPii } from "./errors";
import { shipmaxx } from "./index";

export type PaymentType = "prepaid" | "cod";

export interface QuoteInput {
  pincode: string;
  pieces: number;
  paymentType: PaymentType;
  /** Order value (goods after discount), in paise. ShipMaxx uses it for COD limits. */
  valuePaise: number;
}

export type QuoteResult =
  | { status: "ok"; ratePaise: number; etaDays: number | null; etaDate: string | null; courierName: string; courierCode: string; carrierId: number }
  | { status: "not_serviceable"; reason: string }
  | { status: "unavailable"; reason: "not_configured" | "error" | "bad_answer" };

// What the docs show for one carrier. Unknown extra fields are ignored; missing optional ones are fine.
const Carrier = z.object({
  carrier_id: z.number(),
  courier_name: z.string(),
  courier_code: z.string(),
  rate: z.number().nullable().optional(),
  estimated_delivery_days: z.number().nullable().optional(),
  estimated_delivery_date: z.string().nullable().optional(),
  is_serviceable: z.boolean(),
  reason: z.string().nullable().optional(),
});
const Carriers = z.array(Carrier);

/** The weight we ask ShipMaxx to price: the BILLABLE weight (real weight or volume, whichever is more), exactly what the courier will charge for. */
export const weightKgFor = (pieces: number, box: BoxSize | null = readBoxSize()) => billableWeightKg(pieces, box);

/**
 * Picks the CHEAPEST serviceable carrier that has a usable price (on a tie, the first in ShipMaxx's own order).
 * The customer's delivery fee is based on this, so we never charge for an expensive air service when a cheaper surface one exists.
 * Pure, so it can be tested without any network.
 */
export function pickQuote(data: unknown): QuoteResult {
  const parsed = Carriers.safeParse(data);
  if (!parsed.success) return { status: "unavailable", reason: "bad_answer" };
  const list = parsed.data;
  if (list.length === 0) return { status: "not_serviceable", reason: "No courier covers this pincode." };
  const usable = list.filter((c) => c.is_serviceable && typeof c.rate === "number" && Number.isFinite(c.rate) && c.rate > 0);
  const hit = usable.reduce<(typeof usable)[number] | undefined>((best, c) => (!best || (c.rate as number) < (best.rate as number) ? c : best), undefined);
  if (!hit) {
    const anyServiceableWithoutRate = list.some((c) => c.is_serviceable);
    if (anyServiceableWithoutRate) return { status: "unavailable", reason: "bad_answer" }; // serviceable but no usable price: don't guess
    return { status: "not_serviceable", reason: (list.find((c) => c.reason)?.reason ?? "No courier covers this pincode.").slice(0, 160) };
  }
  return {
    status: "ok",
    ratePaise: Math.round((hit.rate as number) * 100),
    etaDays: typeof hit.estimated_delivery_days === "number" ? hit.estimated_delivery_days : null,
    etaDate: hit.estimated_delivery_date ?? null,
    courierName: hit.courier_name,
    courierCode: hit.courier_code,
    carrierId: hit.carrier_id,
  };
}

// ── Short memory so a shopper changing a size does not spend our 2-requests-per-second on the same answer ──
const TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 500;
const cache = new Map<string, { at: number; result: QuoteResult }>();
const inflight = new Map<string, Promise<QuoteResult>>();
export const _clearQuoteCache = () => { cache.clear(); inflight.clear(); };

export interface QuoteDeps {
  request?: typeof shipmaxx.request;
  configured?: () => boolean;
  now?: () => number;
}

export async function quoteDelivery(input: QuoteInput, deps: QuoteDeps = {}): Promise<QuoteResult> {
  const configured = deps.configured ?? (() => isShipmaxxConfigured());
  if (!configured()) return { status: "unavailable", reason: "not_configured" };
  if (!/^[1-9]\d{5}$/.test(input.pincode)) return { status: "not_serviceable", reason: "That is not a valid pincode." };

  const now = (deps.now ?? Date.now)();
  const weight = weightKgFor(input.pieces);
  const value = Math.max(0, Math.round(input.valuePaise / 100));
  const bucket = Math.ceil(value / 500) * 500; // COD limits depend on the value only roughly: group by Rs 500
  const key = `${input.pincode}|${weight}|${input.paymentType}|${input.paymentType === "cod" ? bucket : 0}`;

  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.result;
  const pending = inflight.get(key);
  if (pending) return pending;

  const run = (async (): Promise<QuoteResult> => {
    let result: QuoteResult;
    try {
      const r = await (deps.request ?? shipmaxx.request)({
        method: "POST",
        path: "/shipping/serviceability",
        kind: "read", // asks a question, changes nothing: safe to ask again if the network hiccups
        json: {
          source_pincode: getSourcePincode(),
          destination_pincode: input.pincode,
          weight_kg: weight,
          payment_type: input.paymentType,
          shipment_type: "forward",
          shipment_value: value,
          filter_type: "all",
          sort_by: "recommended",
        },
      });
      result = pickQuote(r.data);
    } catch (e) {
      if (!(e instanceof ShipmaxxError)) console.error("[shipmaxx] quote failed:", e instanceof Error ? maskPii(e.message, 120) : "unknown");
      result = { status: "unavailable", reason: "error" };
    }
    // Only real answers are remembered. A failure is never cached, so the next shopper tries again.
    if (result.status !== "unavailable") {
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
      cache.set(key, { at: now, result });
    }
    return result;
  })().finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}
