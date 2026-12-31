// @vitest-environment node
/** What a customer can read about their order: nothing internal about ShipMaxx, no admin ids, courier words as plain text. */
import { describe, it, expect } from "vitest";
import { courierUpdatesView, customerOrderView, customerSafeHistory } from "./order-view";

const at = new Date("2026-12-30T10:00:00Z");
const order = (over: Record<string, unknown> = {}) => ({
  _id: "64b7f0f0f0f0f0f0f0f0f0d1", createdAt: at, fulfillmentStatus: "packed", paymentMethod: "razorpay", paymentStatus: "paid", items: [], subtotalPaise: 1, totalPaise: 1,
  deliveryAddress: { name: "R", line1: "x", city: "c", state: "s", pincode: "560001", phone: "9826741358" },
  statusHistory: [
    { status: "payment_verified", note: "Payment verified", at, by: "system" },
    { status: "shipmaxx_created", note: "ShipMaxx order 1042 created [admin 64b7f0f0f0f0f0f0f0f0f0a1]", at, by: "system" },
    { status: "shipmaxx_awb_created", note: "Shipping number AWB123 created [admin abc]", at, by: "admin", actor: "abc" },
    { status: "packed", note: "Packed and ready for pickup by the courier [admin abc]", at, by: "admin", actor: "abc" },
    { status: "cancelled", note: "Customer asked", at, by: "admin", actor: "abc" },
  ],
  shipmaxx: { state: "created", orderId: 1042, awb: "AWB123", awbState: "created", labelUrl: "https://label.example.com/secret.pdf", orderNumber: "CR-X", tracking: { status: "In-Transit", location: "Delhi Hub", at, events: [{ status: "Picked Up", location: "Mumbai", at }, { status: "In-Transit", location: "Delhi Hub", at }] } },
  ...over,
});

describe("customerSafeHistory", () => {
  it("drops every internal ShipMaxx step and any [admin ...] tag; keeps the customer-facing steps", () => {
    const h = customerSafeHistory(order().statusHistory);
    expect(h.map((x) => x.status)).toEqual(["payment_verified", "packed", "cancelled"]);
    expect(JSON.stringify(h.map((x) => x.note))).not.toMatch(/admin|ShipMaxx|AWB123/i);
    expect(JSON.stringify(h)).not.toMatch(/actor|ShipMaxx|AWB123/i);
    expect(h[1].note).toBe("Packed and ready for pickup by the courier");
  });
  it("copes with missing or odd data", () => {
    expect(customerSafeHistory(undefined)).toEqual([]);
    expect(customerSafeHistory([null as any, { status: 5 } as any, { status: "packed" }])).toEqual([{ status: "packed", note: undefined, at: undefined, by: undefined }]);
  });
});

describe("customerOrderView", () => {
  it("shows no ShipMaxx ids, label link or admin identity anywhere", () => {
    const json = JSON.stringify(customerOrderView(order()));
    for (const secret of ["1042", "labelUrl", "label.example.com", "secret.pdf", "abc\"", "64b7f0f0f0f0f0f0f0f0f0a1", "shipmaxx_", "awbState", "orderNumber\":\"CR-X"]) expect(json).not.toContain(secret);
  });
  it("shows the courier's latest words (newest first) as plain text", () => {
    const v = customerOrderView(order()) as any;
    expect(v.courierUpdates).toMatchObject({ status: "In-Transit", location: "Delhi Hub" });
    expect(v.courierUpdates.events.map((e: any) => e.status)).toEqual(["In-Transit", "Picked Up"]);
  });
  it("hides courier updates once the shipping number is cancelled, and when there are none", () => {
    expect((customerOrderView(order({ shipmaxx: { awbState: "cancelled", tracking: { status: "x" } } })) as any).courierUpdates).toBeNull();
    expect((customerOrderView(order({ shipmaxx: undefined })) as any).courierUpdates).toBeNull();
  });
});

describe("courierUpdatesView", () => {
  it("strips tags, trims length and ignores bad dates: nothing from ShipMaxx is ever HTML", () => {
    const v = courierUpdatesView({ status: "<img src=x onerror=alert(1)>Delivered", location: "<script>bad()</script>Indore", at: "not a date", events: [{ status: "<b>x</b>" + "y".repeat(500), location: "", at }] })!;
    expect(v.status).toBe("Delivered");
    expect(v.location).toBe("bad() Indore");
    expect(v.at).toBeNull();
    expect(v.events[0].status.length).toBe(80);
    expect(JSON.stringify(v)).not.toMatch(/<|onerror/);
  });
  it("null when there is nothing to show", () => {
    for (const t of [null, undefined, {}, { status: "" }, { status: 5 }]) expect(courierUpdatesView(t)).toBeNull();
  });
});
