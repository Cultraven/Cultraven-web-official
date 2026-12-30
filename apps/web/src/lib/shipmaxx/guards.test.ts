// @vitest-environment node
import { describe, it, expect } from "vitest";
import { adminMoveBlockedByShipmaxx, adminRefundBlockedByShipmaxx, customerCancelNeedsAdmin, hasShippingNumber } from "./guards";

const plain = {}; // never went to ShipMaxx
const atSm = { shipmaxx: { state: "created", orderId: 1042 } };
const withAwb = { shipmaxx: { state: "created", orderId: 1042, awb: "AWB123456", awbState: "created" } };

describe("admin status changes cannot skip the ShipMaxx steps", () => {
  it("orders that never went to ShipMaxx behave exactly as before", () => {
    for (const to of ["shipped", "out_for_delivery", "delivered", "cancelled", "packed"]) expect(adminMoveBlockedByShipmaxx(plain, to)).toBeNull();
  });
  it("an order at ShipMaxx cannot be marked shipped / out for delivery / delivered before it has a shipping number", () => {
    for (const to of ["shipped", "out_for_delivery", "delivered"]) expect(adminMoveBlockedByShipmaxx(atSm, to)).toMatch(/Approve and ship/);
  });
  it("...but can be packed, held or cancelled while there is no number yet", () => {
    for (const to of ["packed", "confirmed", "on_hold", "cancelled"]) expect(adminMoveBlockedByShipmaxx(atSm, to)).toBeNull();
  });
  it("once it has a shipping number, shipped/delivered are allowed", () => {
    for (const to of ["shipped", "out_for_delivery", "delivered"]) expect(adminMoveBlockedByShipmaxx(withAwb, to)).toBeNull();
  });
  it("an order with a shipping number cannot just be cancelled (cancel it at ShipMaxx first)", () => {
    expect(adminMoveBlockedByShipmaxx(withAwb, "cancelled")).toMatch(/Cancel it at ShipMaxx first/);
  });
  it("neither can one whose number is being created or needs a check", () => {
    for (const awbState of ["creating", "review"]) expect(adminMoveBlockedByShipmaxx({ shipmaxx: { state: "created", orderId: 1, awbState } }, "cancelled")).toMatch(/Sort that out/);
  });
});

describe("customer cancel", () => {
  it("is a request for the admin when a shipping number exists or may exist", () => {
    expect(customerCancelNeedsAdmin(withAwb)).toBe(true);
    expect(customerCancelNeedsAdmin({ shipmaxx: { awbState: "creating" } })).toBe(true);
    expect(customerCancelNeedsAdmin({ shipmaxx: { awbState: "review" } })).toBe(true);
  });
  it("stays instant for orders with no shipping number", () => {
    expect(customerCancelNeedsAdmin(plain)).toBe(false);
    expect(customerCancelNeedsAdmin(atSm)).toBe(false);
    expect(customerCancelNeedsAdmin({ shipmaxx: { awbState: "none" } })).toBe(false);
    expect(hasShippingNumber({ shipmaxx: { awbState: "failed" } })).toBe(false);
  });
});

describe("after the shipping number is cancelled", () => {
  const cancelled = { shipmaxx: { state: "cancelled", orderId: 1042, awb: "AWB123456", awbState: "cancelled" } };
  it("it no longer counts as an active number: the order can be cancelled and the customer can cancel it", () => {
    expect(hasShippingNumber(cancelled)).toBe(false);
    expect(adminMoveBlockedByShipmaxx(cancelled, "cancelled")).toBeNull();
    expect(customerCancelNeedsAdmin(cancelled)).toBe(false);
  });
  it("...but it cannot be marked shipped on the strength of the old number", () => {
    expect(adminMoveBlockedByShipmaxx(cancelled, "shipped")).toMatch(/Approve and ship/);
  });
  it("a number being cancelled counts as active", () => {
    expect(hasShippingNumber({ shipmaxx: { awbState: "cancelling" } })).toBe(true);
  });
});

describe("the refund bookkeeping waits for the courier", () => {
  const active = { fulfillmentStatus: "packed", shipmaxx: { orderId: 1, awb: "AWB123456", awbState: "created" } };
  it("'refunded' is refused while a shipping number is active and the order is still on its way", () => {
    expect(adminRefundBlockedByShipmaxx(active, "refunded")).toMatch(/Cancel it at ShipMaxx first/);
  });
  it("other payment changes are not touched", () => {
    for (const st of ["pending", "paid", "refund_pending", "failed"]) expect(adminRefundBlockedByShipmaxx(active, st)).toBeNull();
  });
  it("allowed once the number is cancelled, for delivered/returned orders, and for orders that never used ShipMaxx", () => {
    expect(adminRefundBlockedByShipmaxx({ ...active, shipmaxx: { ...active.shipmaxx, awbState: "cancelled" } }, "refunded")).toBeNull();
    expect(adminRefundBlockedByShipmaxx({ ...active, fulfillmentStatus: "returned" }, "refunded")).toBeNull();
    expect(adminRefundBlockedByShipmaxx({ fulfillmentStatus: "cancelled", shipmaxx: active.shipmaxx }, "refunded")).toBeNull();
    expect(adminRefundBlockedByShipmaxx({ fulfillmentStatus: "packed" }, "refunded")).toBeNull();
  });
});
