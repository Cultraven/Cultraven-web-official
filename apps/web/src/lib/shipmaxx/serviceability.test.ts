// @vitest-environment node
/** Step 2: the ShipMaxx delivery check, against a fake ShipMaxx answer (no network, no account). */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { pickQuote, quoteDelivery, weightKgFor, _clearQuoteCache } from "./serviceability";
import { ShipmaxxError } from "./errors";

const carrier = (over: Record<string, unknown> = {}) => ({
  carrier_id: 2, courier_name: "Delhivery Surface 1Kg", courier_code: "delhivery", courier_type: "Standard", weight: 0.4, rate: 95.6, currency: "INR",
  estimated_delivery_days: 2, estimated_delivery_date: "18 Jun", is_serviceable: true, reason: null, ...over,
});

describe("pickQuote", () => {
  it("takes the CHEAPEST serviceable carrier (skipping unserviceable ones) and converts rupees to paise", () => {
    const r = pickQuote([carrier({ carrier_id: 9, is_serviceable: false, rate: null, reason: "Pincode not covered" }), carrier(), carrier({ carrier_id: 4, courier_name: "Shadowfax Surface", courier_code: "shadowfax", rate: 44.2 })]);
    expect(r).toEqual({ status: "ok", ratePaise: 4420, etaDays: 2, etaDate: "18 Jun", courierName: "Shadowfax Surface", courierCode: "shadowfax", carrierId: 4 });
  });

  it("on equal prices the first in ShipMaxx's order wins, and a cheaper but unserviceable carrier is never chosen", () => {
    const r = pickQuote([carrier({ carrier_id: 1, rate: 50 }), carrier({ carrier_id: 2, rate: 50 }), carrier({ carrier_id: 3, rate: 10, is_serviceable: false })]) as any;
    expect(r.carrierId).toBe(1);
    expect(r.ratePaise).toBe(5000);
  });

  it("rounds odd rates to the nearest paisa", () => {
    expect((pickQuote([carrier({ rate: 76.7 })]) as any).ratePaise).toBe(7670);
    expect((pickQuote([carrier({ rate: 33.335 })]) as any).ratePaise).toBe(3334);
  });

  it("nobody can deliver: not_serviceable, with ShipMaxx's reason", () => {
    const r = pickQuote([carrier({ is_serviceable: false, rate: null, reason: "Destination pincode not serviceable" })]);
    expect(r).toEqual({ status: "not_serviceable", reason: "Destination pincode not serviceable" });
  });

  it("an empty list means not serviceable", () => {
    expect(pickQuote([]).status).toBe("not_serviceable");
  });

  it("a serviceable carrier with no usable price is NOT guessed at: unavailable", () => {
    expect(pickQuote([carrier({ rate: null })])).toEqual({ status: "unavailable", reason: "bad_answer" });
    expect(pickQuote([carrier({ rate: 0 })])).toEqual({ status: "unavailable", reason: "bad_answer" });
    expect(pickQuote([carrier({ rate: -5 })])).toEqual({ status: "unavailable", reason: "bad_answer" });
  });

  it("an answer that does not look like the docs is unavailable, never trusted", () => {
    for (const bad of [null, "oops", { detail: "x" }, [{ carrier_id: "2" }], [{ rate: 5 }]]) expect(pickQuote(bad)).toEqual({ status: "unavailable", reason: "bad_answer" });
  });

  it("missing ETA is fine", () => {
    const r = pickQuote([carrier({ estimated_delivery_days: undefined, estimated_delivery_date: undefined })]) as any;
    expect(r.status).toBe("ok");
    expect(r.etaDays).toBeNull();
    expect(r.etaDate).toBeNull();
  });
});

describe("weightKgFor", () => {
  it("uses 0.25 kg per piece (client: 250 g / 500 g / 750 g)", () => {
    expect(weightKgFor(1)).toBe(0.25);
    expect(weightKgFor(2)).toBe(0.5);
    expect(weightKgFor(3)).toBe(0.75);
    expect(weightKgFor(0)).toBe(0.25); // never zero
    expect(weightKgFor(2.7)).toBe(0.5); // whole pieces only
  });
});

describe("quoteDelivery", () => {
  beforeEach(() => { _clearQuoteCache(); });
  const base = { pincode: "560001", pieces: 2, paymentType: "prepaid" as const, valuePaise: 179800 };
  const answer = (list: unknown) => vi.fn(async (_req?: unknown) => ({ status: 200, data: list, contentType: "application/json" }));

  it("does nothing and says so when ShipMaxx is not set up (the site keeps working as before)", async () => {
    const request = answer([carrier()]);
    expect(await quoteDelivery(base, { configured: () => false, request: request as any })).toEqual({ status: "unavailable", reason: "not_configured" });
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects a bad pincode without asking ShipMaxx", async () => {
    const request = answer([carrier()]);
    for (const pincode of ["", "12345", "012345", "56000a", "5600011"]) {
      expect((await quoteDelivery({ ...base, pincode }, { configured: () => true, request: request as any })).status).toBe("not_serviceable");
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("sends exactly the fields the docs list, from our Indore address, as a READ", async () => {
    const request = answer([carrier()]);
    const r = await quoteDelivery(base, { configured: () => true, request: request as any });
    expect(r.status).toBe("ok");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toEqual({
      method: "POST", path: "/shipping/serviceability", kind: "read",
      json: { source_pincode: "452005", destination_pincode: "560001", weight_kg: 0.5, payment_type: "prepaid", shipment_type: "forward", shipment_value: 1798, filter_type: "all", sort_by: "recommended" },
    });
  });

  it("remembers a real answer for 10 minutes (same pincode, weight, payment type)", async () => {
    const request = answer([carrier()]);
    let t = 1_000_000;
    const deps = { configured: () => true, request: request as any, now: () => t };
    await quoteDelivery(base, deps);
    await quoteDelivery(base, deps);
    expect(request).toHaveBeenCalledTimes(1);
    await quoteDelivery({ ...base, paymentType: "cod" }, deps); // another payment type: its own answer
    expect(request).toHaveBeenCalledTimes(2);
    await quoteDelivery({ ...base, pieces: 3 }, deps); // another weight
    expect(request).toHaveBeenCalledTimes(3);
    t += 10 * 60_000 + 1;
    await quoteDelivery(base, deps); // expired
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("two shoppers asking at the same moment cost one ShipMaxx call", async () => {
    const request = answer([carrier()]);
    const deps = { configured: () => true, request: request as any };
    const [a, b] = await Promise.all([quoteDelivery(base, deps), quoteDelivery(base, deps)]);
    expect(a).toEqual(b);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("a ShipMaxx failure becomes 'unavailable' (never thrown) and is not remembered", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(new ShipmaxxError("timeout", "slow"))
      .mockResolvedValueOnce({ status: 200, data: [carrier()], contentType: "application/json" });
    const deps = { configured: () => true, request: request as any };
    expect(await quoteDelivery(base, deps)).toEqual({ status: "unavailable", reason: "error" });
    expect((await quoteDelivery(base, deps)).status).toBe("ok"); // the next shopper tries again
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("an unexpected crash is also contained", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deps = { configured: () => true, request: (async () => { throw new TypeError("boom 9876543210"); }) as any };
    expect(await quoteDelivery(base, deps)).toEqual({ status: "unavailable", reason: "error" });
    expect(spy.mock.calls.flat().join(" ")).not.toContain("9876543210"); // not even the message text is logged
    spy.mockRestore();
  });

  it("'not serviceable' IS remembered (it is a real answer)", async () => {
    const request = answer([carrier({ is_serviceable: false, rate: null, reason: "No service" })]);
    const deps = { configured: () => true, request: request as any };
    expect((await quoteDelivery(base, deps)).status).toBe("not_serviceable");
    expect((await quoteDelivery(base, deps)).status).toBe("not_serviceable");
    expect(request).toHaveBeenCalledTimes(1);
  });
});
