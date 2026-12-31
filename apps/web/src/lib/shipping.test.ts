import { describe, expect, it } from "vitest";
import { FREE_SHIPPING_THRESHOLD } from "./constants";
import { codFeeFor, shippingFeePaise, shippingZone, slabsFor, zoneFeePaise } from "./shipping";

const addr = (city: string, state: string, pincode: string) => ({ city, state, pincode });
const INDORE = addr("Indore", "Madhya Pradesh", "452002");
const BELOW = FREE_SHIPPING_THRESHOLD - 100;

describe("which zone a parcel goes to", () => {
  it.each([
    [addr("Indore", "Madhya Pradesh", "452001"), "within-city"],
    [addr("  indore ", "madhya pradesh", "452016"), "within-city"],
    [addr("Bhopal", "Madhya Pradesh", "462001"), "within-state"],
    [addr("Ujjain", "Madhya Pradesh", "456001"), "within-state"],
    [addr("Mumbai", "Maharashtra", "400001"), "rest-of-india"], // metro-to-metro needs a metro origin; Indore is not one
    [addr("Bengaluru", "Karnataka", "560001"), "rest-of-india"],
    [addr("Jaipur", "Rajasthan", "302001"), "rest-of-india"],
    [addr("Guwahati", "Assam", "781001"), "north-east"],
    [addr("Gangtok", "Sikkim", "737101"), "north-east"],
    [addr("Imphal", "Manipur", "795001"), "north-east"],
    [addr("Shillong", "Meghalaya", "793001"), "north-east"],
  ])("%j -> %s", (to, zone) => expect(shippingZone(to)).toBe(zone));
});

describe("delivery fee (Shiprocket rate card + 10%, rounded up to a whole rupee)", () => {
  it("one parcel, by place", () => {
    expect(zoneFeePaise("within-city")).toBe(3200); // 28.80 x 1.10 = 31.68
    expect(zoneFeePaise("within-state")).toBe(3900); // 34.80 x 1.10 = 38.28
    expect(zoneFeePaise("rest-of-india")).toBe(4800); // 43.20 x 1.10 = 47.52
    expect(zoneFeePaise("north-east")).toBe(6400); // 57.60 x 1.10 = 63.36
  });

  it("a heavier parcel pays for each further 0.5 kg slab", () => {
    expect([1, 2, 3, 4, 5].map((q) => slabsFor(q))).toEqual([1, 1, 2, 2, 3]); // 0.25 kg a piece: 0.25 / 0.5 / 0.75 / 1.0 / 1.25 kg -> 1 / 1 / 2 / 2 / 3 slabs
    expect(zoneFeePaise("rest-of-india", 3)).toBe(Math.ceil((4320 + 3960) * 1.1 / 100) * 100); // 3 pieces = 0.75 kg = 2 slabs: 82.80 -> 91.08 -> 92
    expect(zoneFeePaise("rest-of-india", 3)).toBeGreaterThan(zoneFeePaise("rest-of-india", 1));
    expect(zoneFeePaise("rest-of-india", 2)).toBe(zoneFeePaise("rest-of-india", 1)); // 2 pieces = 500 g = still one slab
    expect(zoneFeePaise("north-east", 5)).toBeGreaterThan(zoneFeePaise("rest-of-india", 5));
  });

  it("never charges for delivery from the free-delivery line up (or for an empty cart)", () => {
    expect(shippingFeePaise({ subtotalPaise: FREE_SHIPPING_THRESHOLD, quantity: 1, to: addr("Guwahati", "Assam", "781001") })).toBe(0);
    expect(shippingFeePaise({ subtotalPaise: FREE_SHIPPING_THRESHOLD + 1, quantity: 9, to: INDORE })).toBe(0);
    expect(shippingFeePaise({ subtotalPaise: 0, quantity: 0, to: INDORE })).toBe(0);
  });

  it("just under the line it charges by place", () => {
    expect(shippingFeePaise({ subtotalPaise: BELOW, quantity: 1, to: INDORE })).toBe(3200);
    expect(shippingFeePaise({ subtotalPaise: BELOW, quantity: 1, to: addr("Pune", "Maharashtra", "411001") })).toBe(4800);
    expect(shippingFeePaise({ subtotalPaise: 100, quantity: 1, to: addr("Aizawl", "Mizoram", "796001") })).toBe(6400);
  });

  it("a missing or odd address still gives a sensible (rest of India) answer, never NaN", () => {
    for (const to of [{}, { city: "", state: "", pincode: "" }, { state: "Nowhere" }]) {
      const fee = shippingFeePaise({ subtotalPaise: BELOW, quantity: 1, to });
      expect(Number.isInteger(fee) && fee > 0).toBe(true);
    }
    expect(slabsFor(0)).toBe(1);
    expect(slabsFor(-3)).toBe(1);
    expect(slabsFor(2.9)).toBe(slabsFor(2));
  });
});

describe("COD fee: the courier's flat 30 or 1.8% of the order (whichever is more), +10%, rounded up", () => {
  it("is ₹33 on small orders", () => {
    for (const p of [0, 100, 50_000, 160_000]) expect(codFeeFor(p)).toBe(3300);
  });
  it("grows with the order value once 1.8% passes the flat amount (about ₹1,667)", () => {
    expect(codFeeFor(250_000)).toBe(5000); // 1.8% of 2,500 = 45; +10% = 49.50; rounded up = 50
    expect(codFeeFor(500_000)).toBe(Math.ceil((9000 * 1.1) / 100) * 100); // 90 -> 99
  });
  it("is never below the minimum and rounds to whole rupees", () => {
    for (const p of [0, 1, 99_999, 166_000, 167_000, 480_000, 500_000]) { const f = codFeeFor(p); expect(f).toBeGreaterThanOrEqual(3300); expect(f % 100).toBe(0); }
  });
});
