/**
 * The shipping and COD charges are decided in ONE place (lib/constants.ts). Every sentence that quotes them (policy pages, FAQ, site
 * descriptions, the seed) must say the same thing, so a visitor never reads one price and pays another.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COD_MAX_LABEL, COD_MAX_LIMIT, FREE_SHIPPING_LABEL, FREE_SHIPPING_THRESHOLD } from "./constants";
import { DELIVERY_ESTIMATE, DELIVERY_ESTIMATE_SENTENCE } from "./shipping";

const web = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(web, rel), "utf8");
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

describe("the charges", () => {
  it("are the agreed ones: free from ₹1,999, COD up to ₹3,000, delivery 5–8 business days (an estimate)", () => {
    expect([FREE_SHIPPING_THRESHOLD, COD_MAX_LIMIT]).toEqual([199900, 300000]);
    expect([FREE_SHIPPING_LABEL, COD_MAX_LABEL]).toEqual(["₹1,999", "₹3,000"]);
    expect(DELIVERY_ESTIMATE).toBe("5–8 business days");
    expect(DELIVERY_ESTIMATE_SENTENCE).toMatch(/longer than 8 days/);
    expect(DELIVERY_ESTIMATE_SENTENCE).toMatch(/not a guarantee/);
  });

  it("checkout, cart, drawer and the server's order total read the same rules (no private copies of the numbers)", () => {
    for (const f of ["src/app/api/razorpay/create-order/route.ts", "src/app/(checkout)/checkout/page.tsx", "src/app/(shop)/cart/page.tsx", "src/components/cart/CartDrawer.tsx"]) {
      expect(read(f)).toMatch(/from "@\/lib\/constants"/);
      expect(read(f)).not.toMatch(/\b(99900|4900|2900|3300|199900|9900)\b/);
    }
    // The order route asks resolveDelivery (lib/delivery-quote.ts), which uses the same rate card; the checkout page keeps the same card as its local estimate.
    expect(read("src/app/api/razorpay/create-order/route.ts")).toMatch(/resolveDelivery/);
    expect(read("src/lib/delivery-quote.ts")).toMatch(/shippingFeePaise/);
    expect(read("src/app/(checkout)/checkout/page.tsx")).toMatch(/shippingFeePaise/);
  });
});

describe("the checkout screen shows what the server will charge", () => {
  it("takes the COD fee from the server answer (not only the local rate-card formula), so the total on screen equals the order total", () => {
    const page = read("src/app/(checkout)/checkout/page.tsx");
    expect(page).toMatch(/codFeePaise/);
    expect(page).toMatch(/Math\.max\(sq\.codFeePaise, localCodFee\)/);
  });
  it("confirms the COD code by itself when the 6th digit is typed or pasted", () => {
    expect(read("src/app/(checkout)/checkout/page.tsx")).toMatch(/v\.length === 6 && otp\.stage === "sent" && !placing\) void confirmCode\(v\)/);
  });
});

describe("no text still quotes the old charges", () => {
  const stale = [/₹\s?99(?!\d)/, /₹\s?49(?!\d)\s*(COD|cod)/, /3[–-]5 business days/i]; // 3-5 days was the old delivery time: the site, the emails and the order screens all say DELIVERY_ESTIMATE (5-8 business days) now; // old charges (the free-delivery line is ₹1,999 now, so that figure is no longer 'stale')
  const files = [...walk(path.join(web, "src")).filter((f) => /\.(tsx?|json)$/.test(f) && !/\.test\./.test(f)), path.join(web, "scripts/seed-cms.mjs")];
  it.each(files.map((f) => [path.relative(web, f).replace(/\\/g, "/"), f]))("%s", (_rel, f) => {
    const text = fs.readFileSync(f as string, "utf8");
    for (const re of stale) expect(text, `${_rel} still mentions ${re}`).not.toMatch(re);
  });
});

describe("the written policy matches the charges", () => {
  const legal = JSON.parse(read("src/lib/cms/legal-defaults.json"));
  const flat = JSON.stringify(legal);
  it("the shipping and terms texts quote the same free line as checkout and keep fees out (they are shown at checkout)", () => {
    expect(flat).toContain(`Delivery is free on orders of ${FREE_SHIPPING_LABEL} or more.`);
    expect(flat).toContain(`- **Orders of ${FREE_SHIPPING_LABEL} or more:** delivery is free.`);
    expect(flat).not.toMatch(/Within Indore ₹|Rest of Madhya Pradesh ₹|North East & Sikkim ₹|1\.98%|for each extra 0\.5 kg/);
    expect(flat).toContain("exact amount is shown at checkout");
  });
});
