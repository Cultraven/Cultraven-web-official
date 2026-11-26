import React from "react";
import Image from "@/components/common/CmsImage";
import Link from "next/link";
import { SectionComingSoon } from "./SectionComingSoon";
export interface TrendItem { id: string; title: string; href: string; image: string; alt?: string }

/** Heading + cards come from the database (home.trending). */
export function TrendingNow({ heading, items }: { heading?: string; items: TrendItem[] }) {
  if (items.length === 0) return <SectionComingSoon heading={heading || "Trending Now"} text="What everyone is wearing will show up here soon." />;
  return (
    <section
      className="cv-auto"
      style={{
        backgroundColor: "var(--color-cream)",
        padding: "clamp(4rem,8vw,8rem) 0",
      }}
    >
      <div style={{ paddingInline: "clamp(1.25rem,4vw,5rem)" }}>
        {/* Section heading */}
        <h2
          style={{
            fontFamily: "var(--font-heading)",
            
            fontSize: "clamp(2rem,4.5vw,3.75rem)",
            fontWeight: 600,
            color: "var(--color-navy)",
            marginBottom: "2.5rem",
            lineHeight: 1,
          }}
        >
          {heading}
        </h2>

        {/* 3-column grid */}
        <div
          className="trend-grid"
        >
          {items.map((item) => (
            <TrendCard key={item.id} item={item} />
          ))}
        </div>
      </div>

    </section>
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
            sizes="(max-width: 1024px) 75vw, 33vw"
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
