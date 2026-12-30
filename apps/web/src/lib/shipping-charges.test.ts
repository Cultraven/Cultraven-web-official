/**
 * The shipping and COD charges are decided in ONE place (lib/constants.ts). Every sentence that quotes them (policy pages, FAQ, site
 * descriptions, the seed) must say the same thing, so a visitor never reads one price and pays another.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COD_MAX_LABEL, COD_MAX_LIMIT, FREE_SHIPPING_LABEL, FREE_SHIPPING_THRESHOLD } from "./constants";
import { COD_MIN_LABEL, COD_PERCENT_LABEL, EXTRA_SLAB_TEXT, SHIPPING_FROM_LABEL, ZONE_FEES_TEXT } from "./shipping";

const web = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(web, rel), "utf8");
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

describe("the charges", () => {
  it("are the agreed ones: free from ₹1,999, delivery by place from ₹32, COD from ₹33 (1.98% on larger orders), COD up to ₹3,000", () => {
    expect([FREE_SHIPPING_THRESHOLD, COD_MAX_LIMIT]).toEqual([199900, 300000]);
    expect([FREE_SHIPPING_LABEL, SHIPPING_FROM_LABEL, COD_MIN_LABEL, COD_PERCENT_LABEL, COD_MAX_LABEL]).toEqual(["₹1,999", "₹32", "₹33", "1.98%", "₹3,000"]);
    expect(ZONE_FEES_TEXT).toBe("Within Indore ₹32, Rest of Madhya Pradesh ₹39, Rest of India ₹48, North East & Sikkim ₹64");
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

describe("no text still quotes the old charges", () => {
  const stale = [/₹\s?99(?!\d)/, /₹\s?49(?!\d)\s*(COD|cod)/]; // old charges (the free-delivery line is ₹1,999 now, so that figure is no longer 'stale')
  const files = [...walk(path.join(web, "src")).filter((f) => /\.(tsx?|json)$/.test(f) && !/\.test\./.test(f)), path.join(web, "scripts/seed-cms.mjs")];
  it.each(files.map((f) => [path.relative(web, f).replace(/\\/g, "/"), f]))("%s", (_rel, f) => {
    const text = fs.readFileSync(f as string, "utf8");
    for (const re of stale) expect(text, `${_rel} still mentions ${re}`).not.toMatch(re);
  });
});

describe("the written policy matches the charges", () => {
  const legal = JSON.parse(read("src/lib/cms/legal-defaults.json"));
  const flat = JSON.stringify(legal);
  it("the shipping and terms texts quote the same free line, zone fees and COD fee as checkout", () => {
    expect(flat).toContain(`Delivery is free on orders of ${FREE_SHIPPING_LABEL} or more.`);
    expect(flat).toContain(`- **Orders of ${FREE_SHIPPING_LABEL} or more:** delivery is free.`);
    expect(flat).toContain(ZONE_FEES_TEXT);
    expect(flat).toContain(`${COD_MIN_LABEL}, or ${COD_PERCENT_LABEL} of the order value`);
    const [low, high] = [EXTRA_SLAB_TEXT.split(" / ")[0], EXTRA_SLAB_TEXT.split(" / ").pop()];
    expect(flat).toContain(`adds about ${low} to ${high} for each extra 0.5 kg`);
  });
});
