import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackMeta, trackAddToCart, isTrackedPath, loadPixel } from "./pixel";

const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
beforeEach(() => {
  localStorage.clear();
  delete (window as any).fbq; delete (window as any)._fbq;
  document.head.innerHTML = "";
  vi.stubGlobal("fetch", fetchMock); fetchMock.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

const calls = () => ((window as any).fbq?.queue ?? []).map((a: any) => [...a]);

describe("Meta Pixel in the browser", () => {
  it("sends nothing until the visitor accepts cookies (the Pixel itself can be present, with consent revoked)", () => {
    expect(trackMeta("PageView")).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
    localStorage.setItem("cultraven_cookie_consent", "declined");
    expect(trackMeta("PageView")).toBe("");
    expect(calls().some((c: any[]) => c[0] === "track")).toBe(false);
    expect(calls().some((c: any[]) => c[0] === "consent" && c[1] === "grant")).toBe(false);
  });

  it("loadPixel installs the Pixel with consent revoked so Meta's tools can detect it", () => {
    loadPixel();
    const q = calls();
    expect(q[0]).toEqual(["consent", "revoke"]);
    expect(q[1]).toEqual(["init", "2253361212732010"]);
    expect(document.querySelectorAll('script[src*="fbevents.js"]')).toHaveLength(1);
  });

  it("after consent: installs the Pixel once and sends the same event id to the Pixel and to our server", () => {
    localStorage.setItem("cultraven_cookie_consent", "accepted");
    const id = trackMeta("ViewContent", { value: 1299, content_ids: ["p1"] });
    trackMeta("PageView");
    expect(document.querySelectorAll('script[src*="fbevents.js"]')).toHaveLength(1);
    const q = calls();
    expect(q[0]).toEqual(["consent", "revoke"]);
    expect(q[1]).toEqual(["init", "2253361212732010"]);
    expect(q[2]).toEqual(["consent", "grant"]);
    expect(q[3]).toEqual(["track", "ViewContent", { value: 1299, content_ids: ["p1"], currency: "INR" }, { eventID: id }]);
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body).toMatchObject({ event: "ViewContent", id });
  });

  it("a Pixel-only event (server: false) is not forwarded, and Purchase is never forwarded by the browser", () => {
    localStorage.setItem("cultraven_cookie_consent", "accepted");
    trackMeta("PageView", {}, { server: false });
    trackMeta("Purchase", { value: 1 }, { eventId: "purchase_1" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls().some((c: any[]) => c[1] === "Purchase" && c[3].eventID === "purchase_1")).toBe(true);
  });

  it("AddToCart carries product id, name, quantity, size, price and INR", () => {
    localStorage.setItem("cultraven_cookie_consent", "accepted");
    trackAddToCart([{ productId: "p1", slug: "moonlit-raven-oversized-tee", size: "XL", color: "Pearl White", title: "Moonlit Raven Oversized T-Shirt", pricePaise: 129900, quantity: 2 }]);
    const [, , data] = calls().find((c: any[]) => c[1] === "AddToCart");
    expect(data).toMatchObject({ content_ids: ["p1"], contents: [{ id: "p1", quantity: 2, item_price: 1299 }], content_name: "Moonlit Raven Oversized T-Shirt", value: 2598, currency: "INR", size: "XL", color: "Pearl White", num_items: 2 });
  });

  it("admin and delivery areas are never tracked", () => {
    expect(isTrackedPath("/portal-secure/orders")).toBe(false);
    expect(isTrackedPath("/portal-delivery-access")).toBe(false);
    expect(isTrackedPath("/products/x")).toBe(true);
  });
});
