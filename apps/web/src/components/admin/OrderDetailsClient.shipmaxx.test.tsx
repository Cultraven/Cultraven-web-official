/**
 * The seven order states an admin will meet in the ShipMaxx card: which buttons appear (and which do NOT).
 * The real component is rendered with a fake /api/orders/:id answer. No network, no database, no ShipMaxx.
 */
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OrderDetailsClient from "./OrderDetailsClient";
import { ConfirmProvider, ToastProvider } from "./ui";

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const created = { state: "created", orderId: 90001, orderNumber: "CR-TEST-1", verifiedAt: ago(30) };
const awb = { awbState: "created", awb: "TESTAWB1", awbCourier: "Test Courier", awbCreatedAt: ago(20) };

function order(over: Record<string, unknown>) {
  return {
    _id: "6b3562142487ce7bac4bcc0a", items: [{ title: "Oversized Tee", quantity: 1, pricePaise: 129900, size: "M" }],
    subtotalPaise: 129900, shippingPaise: 5300, codFeePaise: 0, totalPaise: 135200,
    deliveryAddress: { name: "Test", line1: "12 Test St", city: "Bengaluru", state: "Karnataka", pincode: "560001", phone: "9000000001", email: "t@example.com" },
    paymentMethod: "razorpay", paymentStatus: "paid", fulfillmentStatus: "processing", createdAt: ago(120), statusHistory: [], allowedNext: [], ...over,
  };
}

const STATES: Record<string, { order: Record<string, unknown>; shows: string[]; hides: string[] }> = {
  "1 paid online, not sent": { order: order({ shipmaxx: { state: "not_sent" } }), shows: ["Send to ShipMaxx"], hides: ["Approve and ship", "Download label (PDF)", "Approve return pickup"] },
  "2 paid online, sent and checked": { order: order({ shipmaxx: created }), shows: ["Approve and ship"], hides: ["Send to ShipMaxx", "Download label (PDF)"] },
  "3 COD confirmed with the emailed code": { order: order({ paymentMethod: "cod", paymentStatus: "pending", codFeePaise: 3900, codVerifiedAt: ago(100), shipmaxx: created }), shows: ["Approve and ship"], hides: ["Download label (PDF)"] },
  "4 shipping number exists (packed)": { order: order({ fulfillmentStatus: "packed", shipmaxx: { ...created, ...awb } }), shows: ["Download label (PDF)", "Check the courier now", "Cancel shipping number…"], hides: ["Approve and ship", "Send to ShipMaxx"] },
  "5 shipped, courier says in transit": { order: order({ fulfillmentStatus: "shipped", shipmaxx: { ...created, ...awb, tracking: { status: "In transit", location: "Nagpur hub" } } }), shows: ["Download label (PDF)", "Check the courier now"], hides: ["Approve and ship"] },
  "6 held for review": { order: order({ shipmaxx: { state: "review", orderNumber: "CR-TEST-6", note: "ShipMaxx did not answer in time." } }), shows: ["Link it (checks it matches)", "Send it again"], hides: ["Approve and ship", "Send to ShipMaxx"] },
  "7 customer asked to return": { order: order({ fulfillmentStatus: "return_requested", returnReason: "Damaged", shipmaxx: { ...created, ...awb } }), shows: ["Approve return pickup"], hides: ["Approve and ship"] },
};

beforeEach(() => { vi.stubGlobal("fetch", vi.fn()); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("admin order page: ShipMaxx buttons for each state", () => {
  for (const [name, c] of Object.entries(STATES)) {
    it(name, async () => {
      (fetch as any).mockResolvedValue({ ok: true, status: 200, json: async () => ({ order: c.order }) });
      render(<ToastProvider><ConfirmProvider><OrderDetailsClient id="6b3562142487ce7bac4bcc0a" /></ConfirmProvider></ToastProvider>);
      await waitFor(() => expect(screen.getAllByText("ShipMaxx").length).toBeGreaterThan(0));
      const has = (t: string) => screen.queryAllByText(t, { exact: false }).some((el) => /button|a/i.test(el.tagName) || el.closest("button,a"));
      for (const t of c.shows) expect(has(t), `should show "${t}"`).toBe(true);
      for (const t of c.hides) expect(has(t), `should NOT show "${t}"`).toBe(false);
    });
  }
});

describe("admin order page: cancelling and ShipMaxx stay in step", () => {
  const show = async (o: Record<string, unknown>) => {
    (fetch as any).mockResolvedValue({ ok: true, status: 200, json: async () => ({ order: o }) });
    render(<ToastProvider><ConfirmProvider><OrderDetailsClient id="6b3562142487ce7bac4bcc0a" /></ConfirmProvider></ToastProvider>);
    await waitFor(() => expect(screen.getAllByText("ShipMaxx").length).toBeGreaterThan(0));
  };
  it("a cancelled order whose ShipMaxx order is still open (no shipping number) tells the admin to cancel it in ShipMaxx too", async () => {
    await show(order({ fulfillmentStatus: "cancelled", shipmaxx: { ...created, orderId: 705512 } }));
    expect(screen.getByText(/ShipMaxx order #705512 is still open there/)).toBeTruthy();
  });
  it("no such notice when the order is not cancelled, or a shipping number existed (ShipMaxx cancels its own order then)", async () => {
    await show(order({ shipmaxx: created }));
    expect(screen.queryByText(/is still open there/)).toBeNull();
    cleanup();
    await show(order({ fulfillmentStatus: "cancelled", shipmaxx: { ...created, ...awb, awbState: "cancelled" } }));
    expect(screen.queryByText(/is still open there/)).toBeNull();
  });
});
