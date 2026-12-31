/**
 * Cart Store — Zustand client-side cart state.
 *
 * Persists to localStorage via zustand/middleware (persist).
 * Cart items hold the minimum data needed for display + checkout.
 *
 * Money always stored in paise (integer).
 */

import { create } from "zustand";
import { MAX_QTY_PER_LINE } from "@/lib/constants";
import { persist, createJSONStorage } from "zustand/middleware";
import { trackAddToCart } from "@/lib/meta/pixel";

export interface CartItem {
  productId: string;
  slug: string;
  title: string;
  image: string;
  sku: string;
  size: string;
  color: string;
  pricePaise: number;
  mrpPaise?: number;
  quantity: number;
}

/** Most pieces of one shirt (same size and colour) a cart line can hold. */
export const MAX_PER_LINE = MAX_QTY_PER_LINE;

/** The one id for a product + size + colour, used by every "add to cart" button. */
export const cartSku = (slug: string, size: string, color: string) => `${slug}-${size}-${(color || "default").toUpperCase().replace(/\s+/g, "-")}`;

type Variant = Pick<CartItem, "slug" | "size" | "color">;
/** Same thing to wear, whatever the line was saved as. */
export const sameVariant = (a: Variant, b: Variant) => a.slug === b.slug && a.size === b.size && a.color === b.color;

const clampQty = (n: number) => Math.min(Math.max(Math.floor(n) || 1, 1), MAX_PER_LINE);

interface CartState {
  items: CartItem[];
  couponCode: string | null;

  /** Add or increment quantity of a cart item */
  addItem: (item: Omit<CartItem, "quantity">, qty?: number) => void;

  /** Add several items in ONE state update (one re-render, one storage write) */
  addItems: (items: Omit<CartItem, "quantity">[]) => void;

  /** Decrement quantity (removes item when qty reaches 0) */
  removeItem: (sku: string) => void;

  /** Set quantity directly */
  setQuantity: (sku: string, qty: number) => void;

  /** Empty the cart */
  clearCart: () => void;

  /** Total item count (sum of quantities) */
  totalItems: () => number;

  /** Total price in paise */
  totalPaise: () => number;

  /** Set applied coupon code */
  setCouponCode: (code: string | null) => void;
}

export const useCartStore = create<CartState>()(
  persist(
    (set, get) => ({
      items: [],
      couponCode: null,

      addItem: (incoming, qty = 1) => {
        trackAddToCart([{ productId: incoming.productId, slug: incoming.slug, size: incoming.size, color: incoming.color, title: incoming.title, pricePaise: incoming.pricePaise, quantity: clampQty(qty) }]);
        set((state) => {
          const existing = state.items.find((i) => i.sku === incoming.sku || sameVariant(i, incoming));
          if (existing) {
            return {
              items: state.items.map((i) =>
                i === existing
                  ? { ...i, quantity: clampQty(i.quantity + qty) }
                  : i
              ),
            };
          }
          return { items: [...state.items, { ...incoming, quantity: clampQty(qty) }] };
        });
      },

      addItems: (incoming) => {
        trackAddToCart(incoming.map((i) => ({ productId: i.productId, slug: i.slug, size: i.size, color: i.color, title: i.title, pricePaise: i.pricePaise, quantity: 1 })));
        set((state) => {
          const items = [...state.items];
          for (const inc of incoming) {
            const i = items.findIndex((x) => x.sku === inc.sku || sameVariant(x, inc));
            if (i >= 0) items[i] = { ...items[i], quantity: clampQty(items[i].quantity + 1) };
            else items.push({ ...inc, quantity: 1 });
          }
          return { items };
        });
      },

      removeItem: (sku) =>
        set((state) => ({
          items: state.items.filter((i) => i.sku !== sku),
        })),

      setQuantity: (sku, qty) =>
        set((state) => ({
          items:
            qty <= 0
              ? state.items.filter((i) => i.sku !== sku)
              : state.items.map((i) =>
                  i.sku === sku ? { ...i, quantity: clampQty(qty) } : i
                ),
        })),

      clearCart: () => set({ items: [], couponCode: null }),

      setCouponCode: (code) => set({ couponCode: code }),

      totalItems: () =>
        get().items.reduce((acc, i) => acc + i.quantity, 0),

      totalPaise: () =>
        get().items.reduce(
          (acc, i) => acc + i.pricePaise * i.quantity,
          0
        ),
    }),
    {
      name: "cultraven-cart",
      // Rehydrated after mount by <StoreRehydrator/> so the first client render matches the server HTML.
      skipHydration: true,
      storage: createJSONStorage(() => localStorage),
    }
  )
);
