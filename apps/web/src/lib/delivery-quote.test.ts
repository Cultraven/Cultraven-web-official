// @vitest-environment node
/**
 * Step 2: how delivery is decided and priced at order time. ShipMaxx's answer is replaced by a fake, so every outcome can be checked:
 * not set up, down, not deliverable, COD not possible, rate-card pricing, ShipMaxx pricing, free delivery.
 */
import { describe, it, expect, vi } from "vitest";
import { feeSource, resolveDelivery, type ResolveInput } from "./delivery-quote";
import { codFeeFor, shippingFeePaise, withMarkup } from "./shipping";
import type { QuoteResult } from "./shipmaxx/serviceability";

const ok = (over: Partial<Extract<QuoteResult, { status: "ok" }>> = {}): QuoteResult => ({ status: "ok", ratePaise: 9560, etaDays: 3, etaDate: "3 Jan", courierName: "Delhivery", courierCode: "delhivery", carrierId: 2, ...over });
const NO: QuoteResult = { status: "not_serviceable", reason: "No service" };
const DOWN: QuoteResult = { status: "unavailable", reason: "error" };
const NOT_SET_UP: QuoteResult = { status: "unavailable", reason: "not_configured" };

const input = (over: Partial<ResolveInput> = {}): ResolveInput => ({
  to: { city: "Bengaluru", state: "Karnataka", pincode: "560001" }, subtotalPaise: 89900, discountPaise: 0, pieces: 1, paymentMethod: "razorpay", ...over,
});
/** A fake quote function answering by payment type. */
const fake = (prepaid: QuoteResult, cod: QuoteResult = prepaid) => vi.fn(async (q: { paymentType: string; valuePaise: number }) => (q.paymentType === "cod" ? cod : prepaid));
const NOW = new Date("2026-12-30T10:00:00Z");

describe("feeSource", () => {
  it("is ShipMaxx's price unless the owner switches back to the rate card", () => {
    expect(feeSource({} as any)).toBe("shipmaxx");
    expect(feeSource({ SHIPPING_FEE_SOURCE: "" } as any)).toBe("shipmaxx");
    expect(feeSource({ SHIPPING_FEE_SOURCE: "shipmaxx" } as any)).toBe("shipmaxx");
    expect(feeSource({ SHIPPING_FEE_SOURCE: "rate-card" } as any)).toBe("rate-card");
  });
});

describe("ShipMaxx not set up or down: the site works exactly as before", () => {
  it.each([["not set up", NOT_SET_UP], ["down", DOWN]])("%s -> today's rate-card delivery and COD fee, order allowed", async (_n, q) => {
    const quote = fake(q);
    const r = await resolveDelivery(input({ paymentMethod: "cod" }), { quote: quote as any, source: () => "shipmaxx", now: () => NOW });
    const rateCard = shippingFeePaise({ subtotalPaise: 89900, quantity: 1, to: input().to });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.shippingPaise).toBe(rateCard); // even with the ShipMaxx switch on: no ShipMaxx price to use
    expect(r.codFeePaise).toBe(codFeeFor(89900 + rateCard));
    expect(r.quote).toMatchObject({ charged: "rate-card", chargedPaise: rateCard, rateCardPaise: rateCard, fallbackReason: q.status === "unavailable" ? q.reason : undefined });
    expect(r.quote.shipmaxxRatePaise).toBeUndefined();
  });
});

describe("deliverability", () => {
  it("no courier reaches the pincode: the order is refused with a plain message", async () => {
    const r = await resolveDelivery(input(), { quote: fake(NO) as any });
    expect(r).toMatchObject({ ok: false, code: "NOT_SERVICEABLE" });
    expect((r as any).error).toContain("560001");
  });

  it("online payment where COD is impossible is fine, and COD is never even asked", async () => {
    const quote = fake(ok(), NO);
    const r = await resolveDelivery(input({ paymentMethod: "razorpay" }), { quote: quote as any, source: () => "rate-card" });
    expect(r.ok).toBe(true);
    expect(quote).toHaveBeenCalledTimes(1);
    expect(quote.mock.calls[0][0]).toMatchObject({ paymentType: "prepaid" });
  });

  it("COD chosen but ShipMaxx cannot do COD there: refused, customer told to pay online", async () => {
    const r = await resolveDelivery(input({ paymentMethod: "cod" }), { quote: fake(ok(), NO) as any });
    expect(r).toMatchObject({ ok: false, code: "COD_NOT_SERVICEABLE" });
    expect((r as any).error).toMatch(/pay online/i);
  });

  it("COD chosen and possible: asked as 'cod' with the goods value", async () => {
    const quote = fake(ok(), ok());
    const r = await resolveDelivery(input({ paymentMethod: "cod", subtotalPaise: 89900, discountPaise: 10000 }), { quote: quote as any });
    expect(r.ok && r.codAvailable).toBe(true);
    expect(quote.mock.calls.map((c) => [c[0].paymentType, c[0].valuePaise])).toEqual([["prepaid", 79900], ["cod", 79900]]);
  });

  it("COD answer unavailable (ShipMaxx down on the second call): COD is allowed, not blocked by an outage", async () => {
    const r = await resolveDelivery(input({ paymentMethod: "cod" }), { quote: fake(ok(), DOWN) as any });
    expect(r.ok).toBe(true);
  });

  it("free delivery orders are still checked for deliverability", async () => {
    const r = await resolveDelivery(input({ subtotalPaise: 129900 }), { quote: fake(NO) as any });
    expect(r).toMatchObject({ ok: false, code: "NOT_SERVICEABLE" });
  });
});

describe("what the customer is charged", () => {
  it("default (rate card): today's fee, ShipMaxx's own quote is only recorded for comparison", async () => {
    const r = await resolveDelivery(input(), { quote: fake(ok({ ratePaise: 12345 })) as any, source: () => "rate-card", now: () => NOW });
    const rateCard = shippingFeePaise({ subtotalPaise: 89900, quantity: 1, to: input().to });
    expect(r.ok && r.shippingPaise).toBe(rateCard);
    expect(r.ok && r.quote).toEqual({ charged: "rate-card", chargedPaise: rateCard, rateCardPaise: rateCard, shipmaxxRatePaise: 12345, courierName: "Delhivery", carrierId: 2, etaDays: 3, quotedAt: NOW });
  });

  it("ShipMaxx rates switched on: ShipMaxx's rate + our 10% cushion, rounded UP to a whole rupee", async () => {
    const r = await resolveDelivery(input(), { quote: fake(ok({ ratePaise: 9560 })) as any, source: () => "shipmaxx", now: () => NOW });
    expect(r.ok && r.shippingPaise).toBe(withMarkup(9560));
    expect(r.ok && r.shippingPaise).toBe(10600); // 95.60 x 1.10 = 105.16 -> Rs 106
    expect(r.ok && r.quote.charged).toBe("shipmaxx");
    expect(r.ok && r.quote.rateCardPaise).toBe(shippingFeePaise({ subtotalPaise: 89900, quantity: 1, to: input().to }));
  });

  it("free delivery stays free, with either source", async () => {
    for (const source of ["rate-card", "shipmaxx"] as const) {
      const r = await resolveDelivery(input({ subtotalPaise: 199900 }), { quote: fake(ok({ ratePaise: 9560 })) as any, source: () => source });
      expect(r.ok && r.shippingPaise).toBe(0);
    }
  });

  it("COD fee is worked out the same way as before, on goods + the delivery fee that is charged", async () => {
    const r = await resolveDelivery(input({ paymentMethod: "cod", subtotalPaise: 89900, discountPaise: 5000 }), { quote: fake(ok({ ratePaise: 9560 })) as any, source: () => "shipmaxx" });
    expect(r.ok && r.codFeePaise).toBe(codFeeFor(89900 - 5000 + 10600));
  });

  it("COD fee follows ShipMaxx's COD surcharge + 10%, but never drops below the rate-card COD fee", async () => {
    // ShipMaxx: prepaid 50.98, COD 86.38 -> surcharge 35.40 -> x1.10 = 38.94 -> Rs 39 (rate card alone would give Rs 33)
    const r = await resolveDelivery(input({ paymentMethod: "cod" }), { quote: fake(ok({ ratePaise: 5098 }), ok({ ratePaise: 8638 })) as any, source: () => "shipmaxx" });
    expect(r.ok && r.codFeePaise).toBe(3900);
    expect(r.ok && r.codFeePaise).toBeGreaterThan(codFeeFor(89900 + 5608));
    // a tiny surcharge cannot push it under the rate-card fee
    const small = await resolveDelivery(input({ paymentMethod: "cod" }), { quote: fake(ok({ ratePaise: 5098 }), ok({ ratePaise: 5200 })) as any, source: () => "shipmaxx" });
    expect(small.ok && small.codFeePaise).toBe(codFeeFor(89900 + withMarkup(5098)));
    // nonsense (COD cheaper than prepaid) is ignored; with the rate card the surcharge is never used at all
    const odd = await resolveDelivery(input({ paymentMethod: "cod" }), { quote: fake(ok({ ratePaise: 5098 }), ok({ ratePaise: 4000 })) as any, source: () => "shipmaxx" });
    expect(odd.ok && odd.codFeePaise).toBe(codFeeFor(89900 + withMarkup(5098)));
    const card = await resolveDelivery(input({ paymentMethod: "cod" }), { quote: fake(ok({ ratePaise: 5098 }), ok({ ratePaise: 8638 })) as any, source: () => "rate-card" });
    expect(card.ok && card.codFeePaise).toBe(codFeeFor(89900 + shippingFeePaise({ subtotalPaise: 89900, quantity: 1, to: input().to })));
  });

  it("online payment has no COD fee", async () => {
    const r = await resolveDelivery(input({ paymentMethod: "razorpay" }), { quote: fake(ok()) as any });
    expect(r.ok && r.codFeePaise).toBe(0);
  });
});
