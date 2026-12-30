// @vitest-environment node
/**
 * Step 2, in the real order route: the server decides deliverability and the delivery charge before anything is reserved,
 * created or sent to Razorpay. Database, Razorpay, stock and the delivery decision are fakes.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  resolved: { ok: true } as any,
  resolveInputs: [] as any[],
  created: [] as any[],
  rzp: [] as any[],
  reserved: 0,
  released: 0,
  codBlock: null as any,
  tokenOk: true,
  consumeOk: true,
  consumed: 0,
  unconsumed: 0,
  createFails: false,
}));

vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => undefined }));
vi.mock("@/lib/db", () => ({ connectToDatabase: async () => {} }));
vi.mock("@/lib/customer-auth", () => ({ currentCustomer: async () => ({ userId: "u1", email: "buyer@example.com" }) }));
vi.mock("@/lib/order-notify", () => ({ notifyOrderPlaced: async () => {} }));
vi.mock("@/lib/meta/capi", () => ({ sendPurchaseForOrder: async () => {} }));
vi.mock("@/lib/razorpay", () => ({ getRazorpayConfigAsync: async () => ({ keyId: "rzp_test_x", keySecret: "s" }) }));
vi.mock("razorpay", () => ({ default: class { orders = { create: async (o: any) => { h.rzp.push(o); return { id: "order_TEST1" }; } }; } }));
vi.mock("@/lib/inventory", () => ({
  reserveSizeStock: async () => { h.reserved++; return { ok: true, reserved: [] }; },
  releaseSizeStock: async () => { h.released++; },
}));
vi.mock("@/lib/cod-rules", () => ({ codBlockReason: async () => h.codBlock }));
vi.mock("@/lib/cod-otp", async (orig) => {
  const real = await orig<typeof import("@/lib/cod-otp")>();
  return {
    ...real,
    checkCodToken: async () => { if (!h.tokenOk) throw new real.OtpError("TOKEN_INVALID", "Please confirm your Cash on Delivery order with the code we email you."); return { jti: "jti1" }; },
    consumeCodToken: async () => { if (h.consumeOk) h.consumed++; return h.consumeOk; },
    releaseCodToken: async () => { h.unconsumed++; },
  };
});
vi.mock("@/lib/delivery-quote", () => ({ resolveDelivery: async (i: any) => { h.resolveInputs.push(i); return h.resolved; } }));
vi.mock("@/lib/models/Order", () => ({
  Order: {
    findOne: () => ({ select: () => ({ lean: async () => null }) }),
    create: async (doc: any) => { if (h.createFails) throw new Error("db down"); const d = { ...doc, _id: "64b7f0f0f0f0f0f0f0f0f0d1" }; h.created.push(d); return d; },
  },
}));
const tee = { slug: "tee", title: "Tee", image: "/i.jpg", images: [], pricePaise: 89900, mrpPaise: 129900, sizes: ["M", "L"], sizeOptions: [], colors: [], colorOptions: [], inStock: true, _id: "p1" };
vi.mock("@/lib/models/Product", () => ({ Product: { find: async () => [{ ...tee, toObject: () => ({ ...tee }) }] } }));

import { POST } from "./route";
import { _clearRateLimits } from "@/lib/sanitize";

let n = 0;
const order = (over: Record<string, unknown> = {}) =>
  POST(new NextRequest("http://localhost/api/razorpay/create-order", {
    method: "POST",
    headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json", "x-forwarded-for": `10.9.0.${++n % 250 + 1}` },
    body: JSON.stringify({
      items: [{ slug: "tee", quantity: 1, size: "M" }], name: "Rahul Sharma", email: "buyer@example.com", phone: "9826741358",
      address: { line1: "12 MG Road", line2: "", city: "Bengaluru", state: "Karnataka", pincode: "560001" },
      paymentMethod: "cod", ...over,
    }),
  }));

beforeEach(() => {
  _clearRateLimits();
  h.created = []; h.rzp = []; h.resolveInputs = []; h.reserved = 0; h.released = 0; h.codBlock = null; h.tokenOk = true; h.consumeOk = true; h.consumed = 0; h.unconsumed = 0; h.createFails = false;
  h.resolved = { ok: true, shippingPaise: 3900, codFeePaise: 3300, codAvailable: true, etaDays: 3, quote: { charged: "rate-card", chargedPaise: 3900, rateCardPaise: 3900, quotedAt: new Date() } };
});

describe("create-order: delivery decided by the server", () => {
  it("asks the delivery decision with the catalogue subtotal, the address and the payment method", async () => {
    const r = await order();
    expect(r.status).toBe(200);
    expect(h.resolveInputs[0]).toMatchObject({ subtotalPaise: 89900, pieces: 1, paymentMethod: "cod", to: { pincode: "560001", city: "Bengaluru", state: "Karnataka" } });
  });

  it("the stored order uses the server's delivery and COD fees and total, and keeps the quote", async () => {
    await order({ shippingPaise: 1, codFeePaise: 1, totalPaise: 1 }); // browser-sent money fields are not even read
    expect(h.created[0]).toMatchObject({ subtotalPaise: 89900, shippingPaise: 3900, codFeePaise: 3300, totalPaise: 89900 + 3900 + 3300, paymentMethod: "cod" });
    expect(h.created[0].shippingQuote).toMatchObject({ charged: "rate-card", chargedPaise: 3900 });
  });

  it("online payment: Razorpay is asked for exactly the server's total", async () => {
    h.resolved = { ...h.resolved, codFeePaise: 0 };
    const r = await order({ paymentMethod: "razorpay" });
    expect(r.status).toBe(200);
    expect(h.rzp[0].amount).toBe(89900 + 3900);
    expect((await r.json()).amount).toBe(89900 + 3900);
  });

  it("a pincode nobody delivers to: refused with 422, and NOTHING is reserved, created or sent to Razorpay", async () => {
    h.resolved = { ok: false, code: "NOT_SERVICEABLE", error: "Sorry, we can't deliver to pincode 560001 yet. Please try another address." };
    for (const paymentMethod of ["cod", "razorpay"]) {
      const r = await order({ paymentMethod });
      expect(r.status).toBe(422);
      expect((await r.json()).code).toBe("NOT_SERVICEABLE");
    }
    expect(h.created.length).toBe(0);
    expect(h.rzp.length).toBe(0);
    expect(h.reserved).toBe(0);
  });

  it("COD not possible there: refused, with the 'pay online' message", async () => {
    h.resolved = { ok: false, code: "COD_NOT_SERVICEABLE", error: "Cash on Delivery isn't available for this pincode. Please pay online." };
    const r = await order();
    expect(r.status).toBe(422);
    const body = await r.json();
    expect(body.code).toBe("COD_NOT_SERVICEABLE");
    expect(body.error).toMatch(/pay online/i);
    expect(h.created.length).toBe(0);
    expect(h.reserved).toBe(0);
  });
});

describe("create-order: Cash on Delivery needs the emailed code, and has limits", () => {
  it("COD without a valid code: refused (403), nothing reserved, created or charged", async () => {
    h.tokenOk = false;
    const r = await order();
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("COD_OTP_REQUIRED");
    expect(h.created.length).toBe(0);
    expect(h.reserved).toBe(0);
    expect(h.consumed).toBe(0);
  });

  it("COD with a valid code: the order is created, marked as confirmed, and the code is used up exactly once", async () => {
    const r = await order({ codToken: "x" });
    expect(r.status).toBe(200);
    expect(h.created[0].codVerifiedAt).toBeInstanceOf(Date);
    expect(h.consumed).toBe(1);
  });

  it("two orders racing with one code: the loser gets nothing and its stock goes back", async () => {
    h.consumeOk = false;
    const r = await order({ codToken: "x" });
    expect(r.status).toBe(403);
    expect(h.created.length).toBe(0);
    expect(h.released).toBe(1);
  });

  it("if saving the order fails, the customer's code and the stock are handed back", async () => {
    h.createFails = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await order({ codToken: "x" });
    expect(r.status).toBe(500);
    expect(h.released).toBe(1);
    expect(h.unconsumed).toBe(1);
    spy.mockRestore();
  });

  it("a phone over its COD limits (or blocked after refused parcels) is refused before anything is reserved", async () => {
    h.codBlock = { code: "COD_BLOCKED", error: "Cash on Delivery isn't available for this phone number. Please pay online." };
    const r = await order({ codToken: "x" });
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe("COD_BLOCKED");
    expect(h.created.length).toBe(0);
    expect(h.reserved).toBe(0);
  });

  it("online payment does not need a code and is not touched by COD limits", async () => {
    h.tokenOk = false; h.codBlock = { code: "COD_BLOCKED", error: "x" };
    h.resolved = { ...h.resolved, codFeePaise: 0 };
    const r = await order({ paymentMethod: "razorpay" });
    expect(r.status).toBe(200);
    expect(h.consumed).toBe(0);
  });

  it("COD above the cap (₹3,000 including the COD fee) is refused", async () => {
    h.resolved = { ...h.resolved, shippingPaise: 0, codFeePaise: 25000 };
    const r = await order({ codToken: "x", items: [{ slug: "tee", quantity: 3, size: "M" }] }); // 3 x 899 = 2,697 + 250 COD fee = 2,947: allowed
    expect(r.status).toBe(200);
    h.resolved = { ...h.resolved, codFeePaise: 40000 }; // 2,697 + 400 = 3,097: over
    const r2 = await order({ codToken: "x", items: [{ slug: "tee", quantity: 3, size: "M" }] });
    expect(r2.status).toBe(400);
    expect((await r2.json()).error).toContain("₹3,000");
  });

  it("more than 5 pieces of one item is refused", async () => {
    expect((await order({ items: [{ slug: "tee", quantity: 6, size: "M" }], codToken: "x" })).status).toBe(422);
    h.resolved = { ...h.resolved, codFeePaise: 0 };
    expect((await order({ items: [{ slug: "tee", quantity: 5, size: "M" }], paymentMethod: "razorpay" })).status).toBe(200); // 5 is the limit
  });
});
