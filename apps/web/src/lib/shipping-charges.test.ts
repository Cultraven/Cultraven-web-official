/**
 * The shipping and COD charges are decided in ONE place (lib/constants.ts). Every sentence that quotes them (policy pages, FAQ, site
 * descriptions, the seed) must say the same thing, so a visitor never reads one price and pays another.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COD_FEE, COD_FEE_LABEL, COD_MAX_LABEL, COD_MAX_LIMIT, FREE_SHIPPING_LABEL, FREE_SHIPPING_THRESHOLD, SHIPPING_FEE, SHIPPING_FEE_LABEL } from "./constants";

const web = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(web, rel), "utf8");
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

describe("the charges", () => {
  it("are the agreed ones: free from ₹999, ₹49 delivery below that, ₹29 COD fee, COD up to ₹5,000", () => {
    expect([FREE_SHIPPING_THRESHOLD, SHIPPING_FEE, COD_FEE, COD_MAX_LIMIT]).toEqual([99900, 4900, 2900, 500000]);
    expect([FREE_SHIPPING_LABEL, SHIPPING_FEE_LABEL, COD_FEE_LABEL, COD_MAX_LABEL]).toEqual(["₹999", "₹49", "₹29", "₹5,000"]);
  });

  it("checkout, cart, drawer and the server's order total all read the same constants", () => {
    for (const f of ["src/app/api/razorpay/create-order/route.ts", "src/app/(checkout)/checkout/page.tsx", "src/app/(shop)/cart/page.tsx", "src/components/cart/CartDrawer.tsx"]) {
      expect(read(f)).toMatch(/from "@\/lib\/constants"/);
      expect(read(f)).not.toMatch(/\b(99900|4900|2900|199900|9900)\b/); // no private copies of the numbers
    }
  });
});

describe("no text still quotes the old charges", () => {
  const stale = [/₹\s?1,999/, /\b199900\b/, /₹\s?99(?!\d)/, /₹\s?49(?!\d)\s*(COD|cod)/];
  const files = [...walk(path.join(web, "src")).filter((f) => /\.(tsx?|json)$/.test(f) && !/\.test\./.test(f)), path.join(web, "scripts/seed-cms.mjs")];
  it.each(files.map((f) => [path.relative(web, f).replace(/\\/g, "/"), f]))("%s", (_rel, f) => {
    const text = fs.readFileSync(f as string, "utf8");
    for (const re of stale) expect(text, `${_rel} still mentions ${re}`).not.toMatch(re);
  });
});

describe("the written policy matches the charges", () => {
  const legal = JSON.parse(read("src/lib/cms/legal-defaults.json"));
  const flat = JSON.stringify(legal);
  it("the shipping and terms texts quote the same threshold, delivery fee and COD fee as checkout", () => {
    expect(flat).toContain(`Delivery is free on orders of ${FREE_SHIPPING_LABEL} or more. Below that, a delivery fee of ${SHIPPING_FEE_LABEL} applies.`);
    expect(flat).toContain(`- **Orders of ${FREE_SHIPPING_LABEL} or more:** delivery is free.`);
    expect(flat).toContain(`- **Orders below ${FREE_SHIPPING_LABEL}:** a flat delivery fee of ${SHIPPING_FEE_LABEL}.`);
    expect(flat).toContain(`An extra ${COD_FEE_LABEL} COD fee applies.`.replace("An extra", "an extra"));
    expect(flat).toContain(`A COD fee of ${COD_FEE_LABEL} is added at checkout.`);
    expect(flat).toContain(`A ${COD_FEE_LABEL} COD fee is added at checkout.`);
  });
});
