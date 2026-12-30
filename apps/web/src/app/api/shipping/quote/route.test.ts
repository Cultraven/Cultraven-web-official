// @vitest-environment node
/** Step 2: the delivery-quote endpoint. Database, login and the delivery decision are replaced by fakes. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  customer: { userId: "u1", email: "a@b.co" } as { userId: string; email: string } | null,
  products: [] as any[],
  resolved: [] as any[],
  result: { ok: true, shippingPaise: 3900, codFeePaise: 0, codAvailable: true, etaDays: 3, quote: { charged: "rate-card" } } as any,
}));

vi.mock("@/lib/db", () => ({ connectToDatabase: async () => {} }));
vi.mock("@/lib/models/Product", () => ({ Product: { find: () => ({ lean: async () => h.products }) } }));
vi.mock("@/lib/customer-auth", () => ({ currentCustomer: async () => h.customer }));
vi.mock("@/lib/delivery-quote", () => ({ resolveDelivery: async (i: any) => { h.resolved.push(i); return h.result; } }));

import { POST, GET } from "./route";
import { _clearRateLimits } from "@/lib/sanitize";

const tee = { slug: "tee", title: "Tee", pricePaise: 89900, mrpPaise: 129900, sizes: ["M", "L"], sizeOptions: [] };
const req = (body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost:3000/api/shipping/quote", { method: "POST", headers: { "content-type": "application/json", host: "localhost:3000", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const good = { pincode: "560001", city: "Bengaluru", state: "Karnataka", paymentMethod: "cod", items: [{ slug: "tee", quantity: 2, size: "M" }] };

beforeEach(() => {
  _clearRateLimits();
  h.customer = { userId: "u1", email: "a@b.co" };
  h.products = [tee];
  h.resolved = [];
  h.result = { ok: true, shippingPaise: 3900, codFeePaise: 0, codAvailable: true, etaDays: 3, quote: { charged: "rate-card" } };
});

describe("POST /api/shipping/quote", () => {
  it("signed-out visitors cannot use it (every quote may cost a ShipMaxx call)", async () => {
    h.customer = null;
    expect((await POST(req(good))).status).toBe(401);
    expect(h.resolved.length).toBe(0);
  });

  it("another website cannot call it", async () => {
    expect((await POST(req(good, { origin: "https://evil.example.com", "sec-fetch-site": "cross-site" }))).status).toBe(403);
  });

  it("the price comes from the catalogue: a price or total sent by the browser is ignored", async () => {
    const r = await POST(req({ ...good, subtotalPaise: 1, totalPaise: 1, items: [{ slug: "tee", quantity: 2, size: "M", pricePaise: 1 }] }));
    expect(r.status).toBe(200);
    expect(h.resolved[0]).toMatchObject({ subtotalPaise: 2 * 89900, pieces: 2, paymentMethod: "cod", to: { pincode: "560001", city: "Bengaluru", state: "Karnataka" } });
  });

  it("answers with the delivery fee, COD availability and ETA, and nothing about couriers or rates", async () => {
    const body = await (await POST(req(good))).json();
    expect(body).toEqual({ ok: true, shippingPaise: 3900, codFeePaise: 0, codAvailable: true, etaDays: 3, source: "rate-card" });
  });

  it("a pincode we cannot deliver to is a normal answer (ok:false) with a reason", async () => {
    h.result = { ok: false, code: "NOT_SERVICEABLE", error: "Sorry, we can't deliver to pincode 560001 yet." };
    const r = await POST(req(good));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: false, code: "NOT_SERVICEABLE", error: "Sorry, we can't deliver to pincode 560001 yet." });
  });

  it.each([
    ["short pincode", { ...good, pincode: "5600" }],
    ["pincode starting with 0", { ...good, pincode: "012345" }],
    ["zero quantity", { ...good, items: [{ slug: "tee", quantity: 0 }] }],
    ["decimal quantity", { ...good, items: [{ slug: "tee", quantity: 1.5 }] }],
    ["no items", { ...good, items: [] }],
    ["bad payment method", { ...good, paymentMethod: "bitcoin" }],
  ])("rejects %s", async (_n, body) => {
    expect((await POST(req(body))).status).toBe(422);
    expect(h.resolved.length).toBe(0);
  });

  it("rejects database operators and broken JSON", async () => {
    expect((await POST(req({ ...good, items: [{ slug: { $ne: "x" }, quantity: 1 }] }))).status).toBeGreaterThanOrEqual(400);
    expect((await POST(req("{not json"))).status).toBeGreaterThanOrEqual(400);
  });

  it("an unknown product or size is refused", async () => {
    h.products = [];
    expect((await POST(req(good))).status).toBe(400);
    h.products = [tee];
    expect((await POST(req({ ...good, items: [{ slug: "tee", quantity: 1, size: "XXXL" }] }))).status).toBe(400);
  });

  it("is rate limited per customer", async () => {
    let last = 200;
    for (let i = 0; i < 45; i++) last = (await POST(req(good))).status;
    expect(last).toBe(429);
  });

  it("GET is not allowed", async () => {
    expect((await GET()).status).toBe(405);
  });
});
