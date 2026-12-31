// @vitest-environment node
/** ShipMaxx order request/response handling: pure parts. Prepaid vs COD mapping, money in rupees, matching the saved order. */
import { describe, it, expect, vi } from "vitest";
import { buildCreatePayload, compareWithOurs, createShipmaxxOrder, fetchShipmaxxOrder, getPackageSize, paymentTypeOf, shipmaxxOrderNumber, type SourceOrder } from "./orders";
import { ShipmaxxError } from "./errors";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const base: SourceOrder = {
  _id: ID,
  items: [{ sku: "tee-M", title: "Moonlit Raven Oversized T-Shirt", size: "M", color: "Jaguar Black", pricePaise: 89900, quantity: 2 }, { sku: "tee2-L", title: "Hands and Eyes", size: "L", color: "Default", pricePaise: 129900, quantity: 1 }],
  discountPaise: 10000, shippingPaise: 0, codFeePaise: 0, totalPaise: 2 * 89900 + 129900 - 10000, paymentMethod: "razorpay",
  deliveryAddress: { name: "Rahul Sharma", email: "rahul@example.com", line1: "12 MG Road", line2: "Near Metro", city: "Bengaluru", state: "Karnataka", pincode: "560001", phone: "9826741358" },
};
const pkg = { lengthCm: 30, widthCm: 25, heightCmPerPiece: 2 };
const ids = { pickupAddressId: 28, channelId: 3 };

describe("order number", () => {
  it("is our short number plus the order's own id stamp (unique per order)", () => {
    expect(shipmaxxOrderNumber(ID)).toBe("CR-F0F0D1-64b7f0f0".replace("F0F0D1", ID.slice(-6).toUpperCase()));
    expect(shipmaxxOrderNumber(ID).startsWith(`CR-${ID.slice(-6).toUpperCase()}`)).toBe(true);
    expect(shipmaxxOrderNumber("64b7f0f0f0f0f0f0f0f0f0d1")).not.toBe(shipmaxxOrderNumber("64b7f0f1f0f0f0f0f0f0f0d1")); // same tail, different order
  });
});

describe("payment type: online-paid is prepaid, COD is cod, never mixed", () => {
  it("maps both ways", () => {
    expect(paymentTypeOf({ paymentMethod: "razorpay" })).toBe("prepaid");
    expect(paymentTypeOf({ paymentMethod: "cod" })).toBe("cod");
  });
});

describe("buildCreatePayload (fields from the docs only)", () => {
  const p = buildCreatePayload(base, ids, pkg);
  it("has exactly the documented fields", () => {
    expect(Object.keys(p).sort()).toEqual(["channel_id", "customer", "order_number", "other_charges", "package", "payment_method", "pickup_address_id", "products", "shipping_charges", "total_discount"].sort());
    expect(Object.keys(p.customer).sort()).toEqual(["address", "city", "email", "name", "phone", "pincode", "state"]);
    expect(Object.keys(p.package).sort()).toEqual(["height", "length", "weight", "width"]);
  });
  it("uses rupees, our ids, and the right payment type", () => {
    expect(p).toMatchObject({ pickup_address_id: 28, channel_id: 3, payment_method: "prepaid", other_charges: 0, shipping_charges: 0, total_discount: 100 });
    expect(p.products).toEqual([
      { sku: "tee-M", name: "Moonlit Raven Oversized T-Shirt (M, Jaguar Black)", price: 899, quantity: 2 },
      { sku: "tee2-L", name: "Hands and Eyes (L)", price: 1299, quantity: 1 },
    ]);
    expect(p.customer).toMatchObject({ name: "Rahul Sharma", phone: "9826741358", pincode: "560001", address: "12 MG Road, Near Metro" });
  });
  it("parcel: 0.25 kg per piece, height grows with pieces, size from server settings", () => {
    expect(p.package).toEqual({ weight: 0.75, length: 30, width: 25, height: 6 });
  });
  it("what ShipMaxx should add up to equals what the customer paid", () => {
    const sum = p.products.reduce((n, i) => n + i.price * i.quantity, 0) + p.other_charges + p.shipping_charges - p.total_discount;
    expect(Math.round(sum * 100)).toBe(base.totalPaise);
  });
  it("COD: delivery and COD fee travel together as shipping_charges (other_charges stays 0), so ShipMaxx's total equals ours", () => {
    const o: SourceOrder = { ...base, paymentMethod: "cod", shippingPaise: 3900, codFeePaise: 3300, totalPaise: base.totalPaise + 3900 + 3300 };
    const c = buildCreatePayload(o, ids, pkg);
    expect(c).toMatchObject({ payment_method: "cod", shipping_charges: 72, other_charges: 0 }); // 39 delivery + 33 COD fee
    const sum = c.products.reduce((n, i) => n + i.price * i.quantity, 0) + c.other_charges + c.shipping_charges - c.total_discount;
    expect(Math.round(sum * 100)).toBe(o.totalPaise);
  });
  it("trims over-long text and omits an empty email", () => {
    const o = { ...base, deliveryAddress: { ...base.deliveryAddress, email: "", name: "N".repeat(300), line1: "L".repeat(400) } };
    const c = buildCreatePayload(o, ids, pkg);
    expect("email" in c.customer).toBe(false);
    expect(c.customer.name.length).toBe(100);
    expect(c.customer.address.length).toBe(250);
  });
});

describe("parcel size settings", () => {
  const env = { SHIPMAXX_PACKAGE_LENGTH_CM: "30", SHIPMAXX_PACKAGE_WIDTH_CM: "25", SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE: "2.5" } as any;
  it("reads the three settings", () => expect(getPackageSize(env)).toEqual({ lengthCm: 30, widthCm: 25, heightCmPerPiece: 2.5 }));
  it("refuses to guess when any is missing or silly", () => {
    for (const bad of [{}, { ...env, SHIPMAXX_PACKAGE_WIDTH_CM: "" }, { ...env, SHIPMAXX_PACKAGE_LENGTH_CM: "0" }, { ...env, SHIPMAXX_PACKAGE_LENGTH_CM: "abc" }, { ...env, SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE: "500" }]) {
      expect(() => getPackageSize(bad)).toThrow(ShipmaxxError);
    }
  });
});

describe("answers from ShipMaxx", () => {
  it("create: takes the order id from data.order_id", async () => {
    const request = vi.fn(async () => ({ status: 202, data: { status: "success", message: "Order created successfully", data: { order_id: 1042 } }, contentType: "application/json" }));
    expect(await createShipmaxxOrder(buildCreatePayload(base, ids, pkg), request as any)).toEqual({ orderId: 1042 });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: "POST", path: "/orders/create", kind: "write" }));
  });
  it("create: an answer without an id is 'outcome unknown', never 'not created'", async () => {
    const request = vi.fn(async () => ({ status: 202, data: { status: "success" }, contentType: "application/json" }));
    const e: any = await createShipmaxxOrder(buildCreatePayload(base, ids, pkg), request as any).catch((x) => x);
    expect(e).toBeInstanceOf(ShipmaxxError);
    expect(e.outcomeUnknown).toBe(true);
  });
  it("fetch: reads order id, payment method and total", async () => {
    const request = vi.fn(async () => ({ status: 200, data: { status: "success", data: { order: { order_id: 1042, payment_method: "COD ", total_price: 2388.5 } } }, contentType: "application/json" }));
    expect(await fetchShipmaxxOrder(1042, request as any)).toEqual({ orderId: 1042, paymentMethod: "cod", totalPrice: 2388.5, awb: null });
    expect(request).toHaveBeenCalledWith({ path: "/orders/1042", kind: "read" });
  });
  it("fetch: a strange answer is an error", async () => {
    const request = vi.fn(async () => ({ status: 200, data: { data: {} }, contentType: "application/json" }));
    await expect(fetchShipmaxxOrder(1, request as any)).rejects.toBeInstanceOf(ShipmaxxError);
  });
});

describe("compareWithOurs", () => {
  const theirs = { orderId: 1042, paymentMethod: "prepaid", totalPrice: base.totalPaise / 100, awb: null };
  it("matches", () => expect(compareWithOurs(base, theirs, 1042)).toBeNull());
  it("a different total is caught (important for COD: it is the cash we collect)", () => {
    expect(compareWithOurs({ ...base, paymentMethod: "cod" }, { ...theirs, paymentMethod: "cod", totalPrice: 5000 }, 1042)).toContain("total is ₹5000");
  });
  it("COD sent as prepaid (or the reverse) is caught: the customer would pay twice or nothing", () => {
    expect(compareWithOurs({ ...base, paymentMethod: "cod" }, theirs, 1042)).toContain('payment type is "prepaid", ours is "cod"');
    expect(compareWithOurs(base, { ...theirs, paymentMethod: "cod" }, 1042)).toContain('ours is "prepaid"');
  });
  it("a different order id is caught", () => expect(compareWithOurs(base, { ...theirs, orderId: 7 }, 1042)).toContain("order id 7"));
});
