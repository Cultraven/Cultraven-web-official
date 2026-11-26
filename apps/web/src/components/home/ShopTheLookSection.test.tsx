import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: any) => <a href={String(href)} {...rest}>{children}</a> }));
vi.mock("@/components/common/CmsImage", () => ({ default: (p: any) => <img alt={p.alt} src={String(p.src)} /> }));

import { ShopTheLookSection } from "./ShopTheLookSection";
import { useCartStore } from "@/store/cart";

afterEach(() => { cleanup(); useCartStore.setState({ items: [] } as any); });
const cart = () => (useCartStore.getState() as any).items;

const piece = (n: number, sizes?: { size: string; pricePaise: number }[]) => ({
  id: `p${n}`, title: `Tee ${n}`, category: "T-Shirts", href: `/products/tee-${n}`, image: `/uploads/${n}.jpg`, pricePaise: 129900, color: "Jaguar Black", sizes,
});
const S = { size: "S", pricePaise: 129900 };
const XL = { size: "XL", pricePaise: 139900 };
const show = (...products: any[]) => render(<ShopTheLookSection look={{ lookLabel: "LOOK 01", modelImage: "/uploads/look.jpg", products }} />);

describe("Shop the Look sizes", () => {
  it("never adds a sized product without a size", () => {
    show(piece(1, [S, XL]), piece(2, [S, XL]));
    fireEvent.click(screen.getByRole("button", { name: "Add Tee 1 to cart" }));
    fireEvent.click(screen.getByRole("button", { name: /BUY COMPLETE LOOK/ }));
    expect(cart()).toHaveLength(0);
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
  });

  it("adds each piece in the chosen size at that size's price", () => {
    show(piece(1, [S, XL]), piece(2, [S, XL]));
    fireEvent.click(screen.getAllByRole("button", { name: "Size XL" })[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "Size S" })[1]);
    fireEvent.click(screen.getByRole("button", { name: /BUY COMPLETE LOOK — ₹2,698/ }));
    expect(cart().map((i: any) => [i.slug, i.size, i.pricePaise])).toEqual([["tee-1", "XL", 139900], ["tee-2", "S", 129900]]);
  });

  it("a single size is picked by itself; a sold-out piece can't be added and is left out of the total", () => {
    show(piece(1, [S]), piece(2, []));
    expect((screen.getByRole("button", { name: "Add Tee 2 to cart" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /BUY COMPLETE LOOK — ₹1,299/ }));
    expect(cart().map((i: any) => i.size)).toEqual(["S"]);
  });

  it("a piece without product sizes is sold as one size", () => {
    show(piece(1));
    fireEvent.click(screen.getByRole("button", { name: "Add Tee 1 to cart" }));
    expect(cart()[0].size).toBe("Free Size");
  });
});
