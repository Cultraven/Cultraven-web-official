// @vitest-environment node
import crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const orders: any[] = [];
vi.mock("@/lib/db", () => ({ connectToDatabase: vi.fn(async () => {}) }));
vi.mock("@/lib/models/Order", () => ({
  Order: {
    /** Mimics the atomic claim: only an unsent, consented, confirmed order matches, and matching sets the flag. */
    findOneAndUpdate: (q: any, u: any) => {
      const o = orders.find((x) => String(x._id) === String(q._id) && x.metaPurchaseSentAt == null && x.tracking?.consent === true && (x.paymentMethod === "cod" || x.paymentStatus === "paid"));
      if (o) Object.assign(o, u.$set);
      return { lean: async () => (o ? { ...o } : null) };
    },
    updateOne: async (q: any, u: any) => { const o = orders.find((x) => String(x._id) === String(q._id)); if (o) Object.assign(o, u.$set); return {}; },
  },
}));

import { buildUserData, cleanCustomData, hashEmail, hashPhone, orderPurchaseData, purchaseEventId, safeSourceUrl, sendPurchaseForOrder } from "./capi";
import { metaContentId } from "./config";

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const baseOrder = (over: any = {}) => ({
  _id: "65a000000000000000000001", userId: "u1", paymentMethod: "cod", paymentStatus: "pending", totalPaise: 259800, metaPurchaseSentAt: null,
  items: [{ productId: "p1", sku: "moonlit-raven-oversized-tee-XL", size: "XL", color: "Jaguar Black", pricePaise: 129900, quantity: 2 }],
  deliveryAddress: { name: "Asha Kumari Verma", email: " Asha@Example.com ", phone: "09876543210", city: "New Delhi", state: "Delhi", pincode: "110001" },
  tracking: { consent: true, fbp: "fb.1.1700000000000.123456789", fbc: "fb.1.1700000000000.AbCdEf", ip: "203.0.113.9", userAgent: "UA", sourceUrl: "https://cultraven.com/order-success" },
  ...over,
});

beforeEach(() => { orders.length = 0; process.env.META_CAPI_ACCESS_TOKEN = "secret-token"; delete process.env.META_TEST_EVENT_CODE; });
afterEach(() => { vi.restoreAllMocks(); delete process.env.META_CAPI_ACCESS_TOKEN; });

describe("customer matching data", () => {
  it("is trimmed, lower-cased and SHA-256 hashed as Meta requires", () => {
    expect(hashEmail(" Asha@Example.com ")).toBe(sha("asha@example.com"));
    expect(hashPhone("09876543210")).toBe(sha("919876543210"));
    expect(hashPhone("98765 43210")).toBe(sha("919876543210"));
    expect(hashPhone("123")).toBeUndefined();
    const u = buildUserData({ email: "a@b.in", city: "New Delhi", zip: "110 001", ip: "1.2.3.4", userAgent: "UA", fbp: "fb.1.1.2", fbc: "bad value" });
    expect(u.ct).toEqual([sha("newdelhi")]);
    expect(u.zp).toEqual([sha("110001")]);
    expect(u.fbp).toBe("fb.1.1.2");
    expect(u.fbc).toBeUndefined(); // malformed browser ids are dropped
    expect(JSON.stringify(u)).not.toContain("a@b.in");
  });
});

describe("what the browser may send", () => {
  it("keeps known fields only, fixes the currency, limits sizes", () => {
    const d = cleanCustomData({ value: 1299, currency: "USD", content_ids: ["p1", 5, ""], contents: [{ id: "p1", quantity: 500, item_price: 1299 }, { id: "", quantity: 1, item_price: 1 }], content_name: "x".repeat(500), evil: "<script>", value2: 1 });
    expect(d.currency).toBe("INR");
    expect(d.content_ids).toEqual(["p1"]);
    expect(d.contents).toEqual([{ id: "p1", quantity: 99, item_price: 1299 }]);
    expect(d.content_name).toHaveLength(200);
    expect((d as any).evil).toBeUndefined();
    expect(cleanCustomData({ value: -5 }).value).toBeUndefined();
  });
  it("only accepts this shop's own page addresses", () => {
    expect(safeSourceUrl("https://cultraven.com/products/x?color=Red")).toBe("https://cultraven.com/products/x?color=Red");
    expect(safeSourceUrl("https://evil.example/phish")).toMatch(/\/$/);
  });
});

describe("product ids", () => {
  it("follow the catalog id mode", () => {
    const p = { productId: "p1", slug: "moonlit-raven-oversized-tee", size: "XL", color: "Jaguar Black" };
    expect(metaContentId(p, "id")).toBe("p1");
    expect(metaContentId(p, "slug")).toBe("moonlit-raven-oversized-tee");
    expect(metaContentId(p, "variant")).toBe("moonlit-raven-oversized-tee-XL-JAGUAR-BLACK");
  });
  it("the Purchase lists every item with id, quantity, price and the order total in INR", () => {
    const d = orderPurchaseData(baseOrder() as any);
    expect(d).toMatchObject({ value: 2598, currency: "INR", content_type: "product", content_ids: ["p1"], num_items: 2, order_id: "65a000000000000000000001" });
    expect(d.contents).toEqual([{ id: "p1", quantity: 2, item_price: 1299 }]);
  });
});

describe("Purchase to Meta (Conversions API)", () => {
  const stubFetch = (ok = true) => vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(ok ? { events_received: 1 } : { error: { message: "bad" } }), { status: ok ? 200 : 400 }));

  it("a confirmed COD order is sent once, with the shared event id, hashed customer data and the token only in the server request", async () => {
    orders.push(baseOrder());
    const f = stubFetch();
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("sent");
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("skipped"); // repeated callback / refresh
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/2253361212732010/events");
    const body = JSON.parse(String(init.body));
    expect(body.access_token).toBe("secret-token");
    const ev = body.data[0];
    expect(ev).toMatchObject({ event_name: "Purchase", event_id: purchaseEventId(orders[0]._id), action_source: "website", event_source_url: "https://cultraven.com/order-success" });
    expect(ev.user_data.em).toEqual([sha("asha@example.com")]);
    expect(ev.user_data.ph).toEqual([sha("919876543210")]);
    expect(ev.user_data.fbp).toBe("fb.1.1700000000000.123456789");
    expect(ev.user_data.client_ip_address).toBe("203.0.113.9");
    expect(JSON.stringify(ev)).not.toContain("Asha@Example");
  });

  it("an online order is sent only after it is paid", async () => {
    orders.push(baseOrder({ paymentMethod: "razorpay", paymentStatus: "pending" }));
    const f = stubFetch();
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("skipped");
    orders[0].paymentStatus = "failed";
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("skipped");
    orders[0].paymentStatus = "paid";
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("sent");
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("skipped"); // verify + webhook both fire: still one
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("nothing is sent without the shopper's consent or without a token", async () => {
    orders.push(baseOrder({ tracking: { consent: false } }));
    const f = stubFetch();
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("skipped");
    orders[0].tracking.consent = true;
    delete process.env.META_CAPI_ACCESS_TOKEN;
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("skipped");
    expect(f).not.toHaveBeenCalled();
  });

  it("a Meta error gives the order back so a later callback can retry", async () => {
    orders.push(baseOrder());
    stubFetch(false);
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("failed");
    expect(orders[0].metaPurchaseSentAt).toBeNull();
    vi.restoreAllMocks(); stubFetch(true);
    expect(await sendPurchaseForOrder(orders[0]._id)).toBe("sent");
  });

  it("test events go to Events Manager's Test events tab when a code is set", async () => {
    process.env.META_TEST_EVENT_CODE = "TEST123";
    orders.push(baseOrder());
    const f = stubFetch();
    await sendPurchaseForOrder(orders[0]._id);
    expect(JSON.parse(String((f.mock.calls[0][1] as RequestInit).body)).test_event_code).toBe("TEST123");
  });
});
