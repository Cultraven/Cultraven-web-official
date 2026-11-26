"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Image from "@/components/common/CmsImage";
import Link from "next/link";
import { SectionComingSoon } from "./SectionComingSoon";
export interface TrendItem { id: string; title: string; href: string; image: string; alt?: string }

const STEP_MS = 3500;
const HOLD_MS = 7000; // after the shopper touches or clicks, leave the row alone for a while

/** Heading + cards come from the database (home.trending). Shown as one row that scrolls by itself and by hand. */
export function TrendingNow({ heading, items }: { heading?: string; items: TrendItem[] }) {
  const track = useRef<HTMLDivElement>(null);
  const hovering = useRef(false);
  const focused = useRef(false);
  const holdUntil = useRef(0);
  const onScreen = useRef(true);
  const [scrollable, setScrollable] = useState(false);
  const [paused, setPaused] = useState(false);

  /** One card forward or back; from either end it goes round to the other. */
  const step = useCallback((dir: 1 | -1) => {
    const el = track.current;
    const card = el?.querySelector<HTMLElement>(".trend-card");
    if (!el || !card) return;
    const max = el.scrollWidth - el.clientWidth;
    if (dir > 0 && el.scrollLeft >= max - 4) el.scrollTo({ left: 0, behavior: "smooth" });
    else if (dir < 0 && el.scrollLeft <= 4) el.scrollTo({ left: max, behavior: "smooth" });
    else el.scrollBy({ left: dir * (card.offsetWidth + (parseFloat(getComputedStyle(el).columnGap) || 0)), behavior: "smooth" });
  }, []);

  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const measure = () => setScrollable(el.scrollWidth - el.clientWidth > 4);
    measure();
    window.addEventListener("resize", measure);
    const size = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    size?.observe(el);
    const seen = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(([e]) => { onScreen.current = e.isIntersecting; }, { threshold: 0.35 }) : null;
    seen?.observe(el);
    return () => { window.removeEventListener("resize", measure); size?.disconnect(); seen?.disconnect(); };
  }, [items.length]);

  useEffect(() => {
    if (!scrollable || paused || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const id = window.setInterval(() => {
      if (hovering.current || focused.current || !onScreen.current || document.hidden || Date.now() < holdUntil.current) return;
      step(1);
    }, STEP_MS);
    return () => window.clearInterval(id);
  }, [scrollable, paused, step]);

  if (items.length === 0) return <SectionComingSoon heading={heading || "Trending Now"} text="What everyone is wearing will show up here soon." />;
  const hold = () => { holdUntil.current = Date.now() + HOLD_MS; };
  const move = (dir: 1 | -1) => { hold(); step(dir); };

  return (
    <section
      className="cv-auto"
      aria-label={heading || "Trending Now"}
      style={{
        backgroundColor: "var(--color-cream)",
        padding: "clamp(4rem,8vw,8rem) 0",
      }}
    >
      <div className="page-x" style={{ paddingInline: "clamp(1.25rem,4vw,5rem)" }}>
        <div className="trend-head">
          {/* Section heading */}
          <h2
            style={{
              fontFamily: "var(--font-heading)",
              fontSize: "clamp(2rem,4.5vw,3.75rem)",
              fontWeight: 600,
              color: "var(--color-navy)",
              lineHeight: 1,
            }}
          >
            {heading}
          </h2>
          {scrollable ? (
            <div className="trend-nav">
              <button type="button" className="trend-btn" aria-label="Previous items" onClick={() => move(-1)}>
                <Arrow d="M15 18l-6-6 6-6" />
              </button>
              <button type="button" className="trend-btn" aria-label={paused ? "Start auto scrolling" : "Pause auto scrolling"} onClick={() => setPaused((p) => !p)}>
                <Arrow d={paused ? "M8 5l11 7-11 7z" : "M9 5v14M15 5v14"} />
              </button>
              <button type="button" className="trend-btn" aria-label="Next items" onClick={() => move(1)}>
                <Arrow d="M9 18l6-6-6-6" />
              </button>
            </div>
          ) : null}
        </div>

        <div
          ref={track}
          className="trend-grid"
          onPointerEnter={(e) => { if (e.pointerType === "mouse") hovering.current = true; }}
          onPointerLeave={() => { hovering.current = false; }}
          onPointerDown={hold}
          onTouchStart={hold}
          onTouchEnd={hold}
          onWheel={hold}
          onFocus={() => { focused.current = true; }}
          onBlur={() => { focused.current = false; }}
        >
          {items.map((item) => (
            <TrendCard key={item.id} item={item} />
          ))}
        </div>
      </div>

    </section>
  );
}

function Arrow({ d }: { d: string }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function TrendCard({ item }: { item: TrendItem }) {
  return (
    <div className="trend-card">
      <Link href={item.href} style={{ display: "block" }}>
        <span className="trend-photo">
          <Image
            src={item.image}
            alt={item.alt || item.title}
            fill
            sizes="(max-width: 1024px) 75vw, 340px"
            style={{ objectFit: "cover", transition: "transform 0.65s ease" }}
            className="trend-img"
          />
        </span>
        {/* Name sits under the photo, so nothing ever tints or covers the picture */}
        <span className="trend-bar">{item.title}</span>
      </Link>
    </div>
  );
}
