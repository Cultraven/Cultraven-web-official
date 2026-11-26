"use client";
/**
 * ShopCard — the one product card used by every listing (collections, category, search, home sections).
 *
 * Photo (second photo + size picker on hover), wishlist heart, one tag; then brand, title, price + MRP + "% off",
 * "Only few left" and the sizes in stock. On a mouse, hovering the card slides up the size chips: pick one and it goes
 * straight into the cart at that size's price. On touch the sizes are listed under the price and a tap opens the product.
 */
import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import Image from "@/components/common/CmsImage";
import { formatPriceINR } from "@shop/types";
import { useCartStore, cartSku, sameVariant } from "@/store/cart";
import { useUiStore } from "@/store/ui";
import { useWishlisted } from "@/store/wishlist";
import { imagesForColor } from "@/lib/color-images";
import { cardView, isFreeSizeOnly, slugFromHref, type CardProduct } from "@/lib/card-info";
import "@/styles/shop-card.css";

const SIZES_ATTR = "(max-width: 768px) 50vw, (max-width: 1100px) 33vw, 25vw";

export function ShopCard({ product: p, priority = false }: { product: CardProduct; priority?: boolean }) {
  const v = cardView(p);
  const slug = slugFromHref(p.href);
  const addItem = useCartStore((s) => s.addItem);
  const [wishlisted, toggleWishlist] = useWishlisted({ id: p.id, title: p.title, href: p.href, image: p.image, pricePaise: v.pricePaise, mrpPaise: v.mrpPaise });
  const [added, setAdded] = useState<string | null>(null);
  const [selectedColor, setSelectedColor] = useState<{ hex: string; label: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const colors = (p.colors ?? []).filter((c) => c && c.hex && c.label);
  const activeColor = selectedColor ?? colors[0] ?? null;
  // The photos of the chosen colour (if the product has them), else the product's own pictures.
  const colorShots = imagesForColor(p.colorOptions, selectedColor?.label);
  const photo = colorShots[0] ?? p.image;
  const second = colorShots.length ? colorShots[1] : p.hoverImage;
  const hover = second && second !== photo ? second : "";
  const href = selectedColor ? `${p.href}?color=${encodeURIComponent(selectedColor.label)}` : p.href;
  const single = isFreeSizeOnly(v.sizes);
  const openCart = useUiStore((s) => s.openCart);
  // Sizes of the shown colour that are already in the cart: tapping one opens the cart instead of adding it again.
  const cartItems = useCartStore((s) => s.items);
  const inCart = (size: string) => cartItems.some((i) => sameVariant(i, { slug, size, color: activeColor?.label ?? "Default" }));

  const quickAdd = (size: string) => {
    const s = v.sizes.find((x) => x.size === size);
    if (!s || s.soldOut) return;
    const color = activeColor?.label ?? "Default"; // the colour picked on the card
    if (inCart(size)) { openCart(); return; }
    addItem({
      productId: p.id,
      slug,
      title: p.title,
      image: imagesForColor(p.colorOptions, color)[0] ?? p.image,
      sku: cartSku(slug, size, color),
      size,
      color,
      pricePaise: s.pricePaise,
      mrpPaise: s.mrpPaise,
    });
    setAdded(size);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setAdded(null), 1600);
  };

  const rating = p.rating && p.reviewCount ? p.rating : 0;

  return (
    <article className="sc" data-testid="shop-card" data-sold-out={v.soldOut ? "true" : undefined}>
      {/* ── Photo ── */}
      <div className="sc-media">
        <Link href={href} className="sc-photo" aria-label={p.title} tabIndex={-1}>
          <Image src={photo} alt={p.title} fill sizes={SIZES_ATTR} priority={priority} className="sc-img sc-img-1" />
          {hover ? <Image src={hover} alt="" aria-hidden="true" fill sizes={SIZES_ATTR} className="sc-img sc-img-2" /> : null}
        </Link>
        {v.badge ? <span className="sc-badge" data-kind={v.soldOut ? "sold" : "tag"}>{v.badge}</span> : null}
        <button type="button" className="sc-heart" aria-label={wishlisted ? "Remove from wishlist" : "Add to wishlist"} aria-pressed={wishlisted} onClick={toggleWishlist}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill={wishlisted ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2.4" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
          </svg>
        </button>
      </div>

      {/* ── Text info ── */}
      <Link href={href} className="sc-info">
        <span className="sc-meta">
          <span className="sc-brand">CULTRAVEN</span>
          {rating ? <span className="sc-rating" aria-label={`Rated ${rating} out of 5`}>★ {rating.toFixed(1)} <i>({p.reviewCount})</i></span> : null}
        </span>
        <h3 className="sc-title">{p.title}</h3>
        <span className="sc-price">
          <b data-testid="sc-price">{formatPriceINR(v.pricePaise)}</b>
          {v.off > 0 ? (
            <>
              <s>{formatPriceINR(v.mrpPaise)}</s>
              <span className="sc-off" data-testid="sc-off">{v.off}% off</span>
            </>
          ) : null}
          {v.varies ? <em>onwards</em> : null}
        </span>
        {v.fewLeft ? <span className="sc-few">Only a few left</span> : null}
      </Link>

      {/* ── Color swatches — clickable, always visible when admin sets colors ── */}
      {colors.length > 0 ? (
        <div className="sc-color-row" aria-label={`Colour options for ${p.title}`}>
          <span className="sc-color-label">
            Color: <strong>{activeColor?.label}</strong>
          </span>
          <div className="sc-color-swatches">
            {colors.slice(0, 6).map((c) => (
              <button
                key={c.hex + c.label}
                type="button"
                className="sc-color-swatch"
                title={c.label}
                style={{ background: c.hex }}
                data-selected={activeColor?.hex === c.hex && activeColor?.label === c.label ? "true" : undefined}
                aria-label={`Colour: ${c.label}`}
                aria-pressed={activeColor?.hex === c.hex && activeColor?.label === c.label}
                onClick={(e) => { e.preventDefault(); setSelectedColor(c); }}
              />
            ))}
          </div>
        </div>
      ) : null}

      {/* ── Quick-add panel — two options: size chips (add to cart) + buy now ── */}
      {!v.soldOut ? (
        <div className="sc-size-row" role="group" aria-label={`Add ${p.title} to cart`}>
          {/* Row 1: size chips (each click = add to cart) */}
          <div className="sc-chips-row">
            {single ? (
              <>
                <span className="sc-chips-label">{added ? "Added to cart ✓" : "Add to cart"}</span>
                <button type="button" className="sc-chip sc-chip-full" aria-live="polite" aria-label={inCart(v.sizes[0]?.size) ? `Size ${v.sizes[0]?.size} is in your cart, view cart` : `Add size ${v.sizes[0]?.size ?? "One size"} to cart`} onClick={() => quickAdd(v.sizes[0].size)} data-added={added || inCart(v.sizes[0]?.size) ? "true" : undefined}>
                  {inCart(v.sizes[0]?.size) ? "GO TO CART →" : (v.sizes[0]?.size ?? "One size")}
                </button>
              </>
            ) : (
              <>
              <span className="sc-chips-label">{added ? "Added to cart ✓" : "Add to cart"}</span>
              {v.sizes.map((s) => (
                <button
                  key={s.size}
                  type="button"
                  className="sc-chip"
                  disabled={s.soldOut}
                  data-added={added === s.size || inCart(s.size) ? "true" : undefined}
                  title={inCart(s.size) ? "In your cart. Tap to view." : undefined}
                  aria-label={s.soldOut ? `Size ${s.size} sold out` : inCart(s.size) ? `Size ${s.size} is in your cart, view cart` : `Add size ${s.size} to cart`}
                  onClick={() => quickAdd(s.size)}
                >
                  <span className="sc-chip-sz">{s.size}{inCart(s.size) ? " ✓" : ""}</span>
                  {v.varies ? <span className="sc-chip-price">{formatPriceINR(s.pricePaise)}</span> : null}
                </button>
              ))}
              </>
            )}
          </div>
          {/* Row 2: buy now — goes straight to the product page */}
          <Link href={href} className="sc-cop-btn">BUY NOW →</Link>
        </div>
      ) : (
        <div className="sc-size-row sc-size-row-sold">
          <span className="sc-sizes-sold">Currently unavailable</span>
        </div>
      )}
    </article>
  );
}

/** Loading placeholder with the same proportions, so the grid doesn't jump when the products arrive. */
export function ShopCardSkeleton() {
  return (
    <div className="sc sc-skel" aria-hidden="true">
      <div className="sc-media" />
      <div className="sc-info"><span className="sc-line" style={{ width: "35%" }} /><span className="sc-line" style={{ width: "85%" }} /><span className="sc-line" style={{ width: "50%" }} /></div>
    </div>
  );
}
