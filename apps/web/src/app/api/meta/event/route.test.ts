// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent: any[] = [];
vi.mock("@/lib/meta/capi", async (orig) => ({ ...(await orig<typeof import("@/lib/meta/capi")>()), sendToMeta: vi.fn(async (e: any[]) => { sent.push(...e); return { ok: true }; }) }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: (fn: () => unknown) => { void fn(); } }));

import { NextRequest } from "next/server";
import { POST } from "./route";

let n = 0;
const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new NextRequest("http://localhost/api/meta/event", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost", "x-forwarded-for": `10.1.0.${++n}`, "user-agent": "TestBrowser", ...headers }, body: JSON.stringify(body) }));

beforeEach(() => { sent.length = 0; process.env.META_CAPI_ACCESS_TOKEN = "t"; });
afterEach(() => { delete process.env.META_CAPI_ACCESS_TOKEN; });

describe("/api/meta/event", () => {
  it("forwards a browser event with the SAME event id and the shopper's server-side details", async () => {
    const res = await post({ event: "AddToCart", id: "AddToCart_abc-123456", url: "https://cultraven.com/products/x", fbp: "fb.1.1700000000000.55", data: { value: 1299, content_ids: ["p1"], contents: [{ id: "p1", quantity: 1, item_price: 1299 }], size: "XL" } }, { cookie: "_fbc=fb.1.1700000000000.ClickId_1" });
    expect(res.status).toBe(204);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ event_name: "AddToCart", event_id: "AddToCart_abc-123456", action_source: "website", event_source_url: "https://cultraven.com/products/x" });
    expect(sent[0].custom_data).toMatchObject({ value: 1299, currency: "INR", content_ids: ["p1"], size: "XL" });
    expect(sent[0].user_data).toMatchObject({ client_user_agent: "TestBrowser", fbp: "fb.1.1700000000000.55", fbc: "fb.1.1700000000000.ClickId_1" });
    expect(typeof sent[0].event_time).toBe("number");
  });

  it("never accepts Purchase (or anything unknown) from the browser", async () => {
    expect((await post({ event: "Purchase", id: "Purchase_abcdefgh", data: { value: 1 } })).status).toBe(422);
    expect((await post({ event: "Lead", id: "Lead_abcdefgh" })).status).toBe(422);
    expect(sent).toHaveLength(0);
  });

  it("refuses requests from another site, and does nothing until the token is set", async () => {
    expect((await post({ event: "PageView", id: "PageView_abcdefgh" }, { origin: "https://evil.example" })).status).toBe(403);
    delete process.env.META_CAPI_ACCESS_TOKEN;
    expect((await post({ event: "PageView", id: "PageView_abcdefgh" })).status).toBe(204);
    expect(sent).toHaveLength(0);
  });
});
