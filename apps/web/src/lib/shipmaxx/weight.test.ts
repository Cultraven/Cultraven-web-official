import { afterEach, describe, expect, it, vi } from "vitest";
import { VOLUMETRIC_DIVISOR, billableWeightKg, deadWeightKg, parcelHeightCm, readBoxSize, volumetricWeightKg, type BoxSize } from "./weight";
import { buildCreatePayload } from "./orders";
import { weightKgFor } from "./serviceability";
import { slabsFor, zoneFeePaise } from "../shipping";

/** The box the owner entered (40.64 x 33.02 cm, 4 cm per piece) and a small parcel. */
const BIG: BoxSize = { lengthCm: 40.64, widthCm: 33.02, heightCmPerPiece: 4 };
const SMALL: BoxSize = { lengthCm: 30, widthCm: 25, heightCmPerPiece: 3 };

afterEach(() => vi.unstubAllEnvs());

describe("ShipMaxx's rule: chargeable = max(dead weight, L x B x H / 5000)", () => {
  it("the divisor is 5000 (ShipMaxx API document)", () => { expect(VOLUMETRIC_DIVISOR).toBe(5000); });
  it("dead weight is 250 g per packed piece and is never increased", () => {
    expect([1, 2, 3, 5].map(deadWeightKg)).toEqual([0.25, 0.5, 0.75, 1.25]);
  });
  it("matches the first live order: 40.64 x 33.02 x 4 cm = 1.074 kg (what the ShipMaxx app showed)", () => {
    expect(volumetricWeightKg(1, BIG)).toBe(1.074);
    expect(billableWeightKg(1, BIG)).toBe(1.074);
  });
  it("a small parcel is billed by its real weight", () => {
    expect(volumetricWeightKg(1, SMALL)).toBe(0.45); // 30 x 25 x 3 / 5000
    expect(billableWeightKg(1, SMALL)).toBe(0.45);
    expect(billableWeightKg(1, { lengthCm: 20, widthCm: 15, heightCmPerPiece: 2 })).toBe(0.25); // volume 0.12 kg: the real 0.25 kg wins
  });
  it("more pieces make the parcel taller (height per piece x pieces) and heavier", () => {
    expect(parcelHeightCm(2, BIG)).toBe(8);
    expect(volumetricWeightKg(2, BIG)).toBe(2.147);
    expect(billableWeightKg(3, SMALL)).toBe(1.35);
  });
  it("without a configured box size only the real weight is known", () => {
    expect(billableWeightKg(2, null)).toBe(0.5);
  });
  it("reads the box size from the settings, or null (never a guess) when anything is missing or silly", () => {
    expect(readBoxSize({ SHIPMAXX_PACKAGE_LENGTH_CM: "40.64", SHIPMAXX_PACKAGE_WIDTH_CM: "33.02", SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE: "4" } as any)).toEqual(BIG);
    expect(readBoxSize({ SHIPMAXX_PACKAGE_LENGTH_CM: "40.64", SHIPMAXX_PACKAGE_WIDTH_CM: "33.02" } as any)).toBeNull();
    expect(readBoxSize({ SHIPMAXX_PACKAGE_LENGTH_CM: "40.64", SHIPMAXX_PACKAGE_WIDTH_CM: "33.02", SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE: "4cm" } as any)).toBeNull();
    expect(readBoxSize({} as any)).toBeNull();
  });
});

describe("checkout price and the shipment use the SAME billable weight", () => {
  const order = (qty: number): any => ({
    _id: "6b36136ad6cb0be4536d81d6", paymentMethod: "cod", subtotalPaise: 129900 * qty, discountPaise: 0, shippingPaise: 3300, codFeePaise: 3900, totalPaise: 129900 * qty + 7200,
    items: [{ sku: "S", title: "Tee", size: "XL", color: "White", pricePaise: 129900, quantity: qty }],
    deliveryAddress: { name: "A B", phone: "9876512399", line1: "12 Test Street", city: "Indore", state: "Madhya Pradesh", pincode: "452005" },
  });
  it.each([1, 2, 3, 5])("%i piece(s): the weight asked at checkout = max(real weight sent, volume of the box sent)", (qty) => {
    for (const box of [BIG, SMALL]) {
      const payload = buildCreatePayload(order(qty), { pickupAddressId: 1, channelId: 1 }, box);
      const sentDead = payload.package.weight, sentVolume = (payload.package.length * payload.package.width * payload.package.height) / VOLUMETRIC_DIVISOR;
      expect(sentDead).toBe(deadWeightKg(qty)); // the real weight sent is untouched
      expect(weightKgFor(qty, box)).toBeCloseTo(Math.max(sentDead, sentVolume), 2);
    }
  });
  it("the quote follows the box setting (server environment), as the order payload does", () => {
    vi.stubEnv("SHIPMAXX_PACKAGE_LENGTH_CM", "40.64"); vi.stubEnv("SHIPMAXX_PACKAGE_WIDTH_CM", "33.02"); vi.stubEnv("SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE", "4");
    expect(weightKgFor(1)).toBe(1.074);
    vi.stubEnv("SHIPMAXX_PACKAGE_LENGTH_CM", "30"); vi.stubEnv("SHIPMAXX_PACKAGE_WIDTH_CM", "25"); vi.stubEnv("SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE", "3");
    expect(weightKgFor(1)).toBe(0.45);
  });
  it("the fallback rate card is billed by the same weight (0.5 kg slabs)", () => {
    expect(slabsFor(1)).toBe(1);
    expect(slabsFor(1, 1.074)).toBe(3);
    expect(zoneFeePaise("rest-of-india", 1, 1.074)).toBeGreaterThan(zoneFeePaise("rest-of-india", 1));
    expect(zoneFeePaise("rest-of-india", 1, 0.25)).toBe(zoneFeePaise("rest-of-india", 1));
  });
});
