import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: any) => <a href={String(href)} {...rest}>{children}</a> }));
vi.mock("@/components/common/CmsImage", () => ({ default: (p: any) => <img alt={p.alt} src={String(p.src)} /> }));

import { imagesForColor } from "./color-images";
import { ProductWriteSchema } from "./product-schema";
import { normalizeProduct } from "./products";
import { ShopCard } from "@/components/shop/ShopCard";
import { useCartStore } from "@/store/cart";

afterEach(() => { cleanup(); useCartStore.setState({ items: [] } as any); });

const options = [
  { color: "Jaguar Black", images: ["/uploads/black.jpg", "/uploads/black-close.jpg"] },
  { color: "Cherry Red", images: ["/uploads/red.jpg"] },
  { color: "Pearl White" },
];

describe("photos per colour", () => {
  it("finds a colour's photos by name, ignoring case and spaces; none gives an empty list", () => {
    expect(imagesForColor(options, " cherry red ")).toEqual(["/uploads/red.jpg"]);
    expect(imagesForColor(options, "Pearl White")).toEqual([]);
    expect(imagesForColor(options, "Green")).toEqual([]);
    expect(imagesForColor(undefined, "Cherry Red")).toEqual([]);
    expect(imagesForColor(options, "")).toEqual([]);
  });

  const product = { title: "T", slug: "t", description: "d", pricePaise: 129900, image: "/uploads/black.jpg", category: "t-shirts", colorOptions: options };

  it("the admin can save them (uploads only or https), and not an unsafe address", () => {
    const valid = { ...product, image: "/uploads/0123456789abcdef0123456789abcdef.jpg" };
    const ok = ProductWriteSchema.safeParse({ ...valid, colorOptions: [{ color: "Cherry Red", images: ["/uploads/0123456789abcdef0123456789abcdef.jpg", "https://x.com/a.jpg"] }] });
    expect(ok.success).toBe(true);
    expect(ok.success && ok.data.colorOptions?.[0].images).toHaveLength(2);
    expect(ProductWriteSchema.safeParse({ ...valid, colorOptions: [{ color: "Red", images: ["javascript:alert(1)"] }] }).success).toBe(false);
  });

  it("they reach the website with the product", () => {
    expect(normalizeProduct({ ...product, _id: "1", colors: [{ hex: "#000000", label: "Jaguar Black" }] }).colorOptions[0].images).toEqual(options[0].images);
  });

  it("picking a colour on a card shows that colour's photo, links to it, and the cart gets that photo", () => {
    render(
      <ShopCard product={{ id: "1", title: "Moonlit Raven", href: "/products/moonlit-raven", image: "/uploads/black.jpg", pricePaise: 129900, sizes: ["M"],
        colors: [{ hex: "#1c1b1a", label: "Jaguar Black" }, { hex: "#b3202a", label: "Cherry Red" }], colorOptions: options }} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Colour: Cherry Red" }));
    expect((screen.getByAltText("Moonlit Raven") as HTMLImageElement).getAttribute("src")).toBe("/uploads/red.jpg");
    expect(screen.getByRole("link", { name: /BUY NOW/i }).getAttribute("href")).toBe("/products/moonlit-raven?color=Cherry%20Red");
    fireEvent.click(screen.getByRole("button", { name: /Add size M to cart/i }));
    const item = (useCartStore.getState() as any).items[0];
    expect(item).toMatchObject({ color: "Cherry Red", image: "/uploads/red.jpg", pricePaise: 129900, size: "M" });
  });
});
