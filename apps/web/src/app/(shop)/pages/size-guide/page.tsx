import type { Metadata } from "next";
import { PageHero } from "@/components/common/PageHero";

export const metadata: Metadata = {
  title: "Size Guide",
  description: "Find your perfect CULTRAVEN size. Size charts for oversized, basic and polo T-shirts and bottoms. Includes fit guide and how to measure.",
};

/** T-shirt measurements as supplied by the maker (inches). */
const TEE_HEADERS = ["Size", "Chest (in)", "Sleeve Length (in)", "Length (in)", "Shoulder Length (in)", "Sleeve Hole (in)"];

const SIZE_CHART = {
  oversized: {
    label: "Oversized T-Shirts",
    headers: TEE_HEADERS,
    rows: [
      ["M", "42", "9.5", "28", "11.25", "15"],
      ["L", "44", "10", "29", "11.5", "15.25"],
      ["XL", "46", "10", "30", "11.5", "16"],
      ["XXL", "48", "10.5", "30", "12", "17"],
    ],
  },
  basic: {
    label: "Basic T-Shirts",
    headers: TEE_HEADERS,
    rows: [
      ["M", "38", "7", "26", "16.5", "13"],
      ["L", "40", "8", "27", "16.75", "13"],
      ["XL", "42", "8.5", "28", "17.5", "14"],
      ["XXL", "44", "8.5", "29", "—", "15"], // the maker's chart prints 8.5 for this shoulder (less than XL): left blank until confirmed
    ],
  },
  polo: {
    label: "Polo T-Shirts",
    headers: TEE_HEADERS,
    rows: [
      ["M", "39", "8", "27.5", "16.5", "13"],
      ["L", "41", "8.5", "28", "17", "14"],
      ["XL", "43", "9", "29", "18", "14"],
      ["XXL", "45", "9.5", "29.5", "18", "15"],
    ],
  },
  bottoms: {
    label: "Cargos, Jeans & Trousers",
    headers: ["Size", "Waist (in)", "Hip (in)", "Inseam (in)", "Length (in)"],
    rows: [
      ["M / 30", "30", "37", "29.5", "41"],
      ["L / 32", "32", "39", "30", "42"],
      ["XL / 34", "34", "41", "30.5", "43"],
      ["XXL / 36", "36", "43", "31", "44"],
    ],
  },
};

const FITS = [
  { name: "REGULAR", desc: "True to body. Follows your natural shape without excess fabric. Classic and clean." },
  { name: "RELAXED", desc: "1–2 sizes above regular. Comfortable, easygoing silhouette. Still structured." },
  { name: "OVERSIZED", desc: "Drop-shoulder, extended length, wide body. The CULTRAVEN signature silhouette. Size down for regular oversized." },
  { name: "BAGGY", desc: "Maximum volume. Extreme drop on crotch and leg opening. For the bold." },
];

export default function SizeGuidePage() {
  return (
    <div style={{ backgroundColor: "var(--color-cream)", minHeight: "100dvh" }}>
      <PageHero slug="size-guide" defaults={{ eyebrow: "FIT MATTERS", title: "Size Guide", subtitle: "All measurements are in inches. Our garments are cut oversized — read the fit guide before selecting your size." }} />

      <div style={{ padding: "clamp(3rem,6vw,6rem) clamp(1.25rem,4vw,5rem)" }}>
        {/* How to Measure */}
        <div style={{ marginBottom: "3rem", padding: "2rem", backgroundColor: "var(--color-mist)" }}>
          <h2 style={{ fontFamily: "var(--font-sans)", fontWeight: 800, fontSize: "0.82rem", letterSpacing: "0.2em", textTransform: "uppercase", color: "var(--color-navy)", marginBottom: "1.5rem" }}>HOW TO MEASURE</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: "2rem" }} className="measure-grid">
            {[
              { label: "CHEST", desc: "Measure around the fullest part of your chest, keeping the tape horizontal." },
              { label: "WAIST", desc: "Measure around your natural waistline, keeping the tape comfortably loose." },
              { label: "INSEAM", desc: "Measure from the crotch seam down to the bottom of the leg." },
            ].map((m) => (
              <div key={m.label}>
                <p style={{ fontFamily: "var(--font-sans)", fontWeight: 800, fontSize: "0.7rem", letterSpacing: "0.16em", textTransform: "uppercase", color: "var(--color-navy)", marginBottom: "0.5rem" }}>{m.label}</p>
                <p style={{ fontFamily: "var(--font-sans)", fontSize: "0.82rem", color: "#4B5563", lineHeight: 1.7 }}>{m.desc}</p>
              </div>
            ))}
          </div>
        </div>

        {/* Size Tables */}
        <p style={{ fontFamily: "var(--font-sans)", fontSize: "0.85rem", fontWeight: 600, color: "var(--color-navy)", marginBottom: "2rem" }}>All measurements are in inches and may vary by up to ±0.5 inch.</p>
        {Object.values(SIZE_CHART).map((chart) => (
          <div key={chart.label} style={{ marginBottom: "3rem" }}>
            <h2 style={{ fontFamily: "var(--font-heading)", fontSize: "2rem", fontWeight: 600, color: "var(--color-navy)", marginBottom: "1.25rem" }}>{chart.label}</h2>
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead>
                  <tr style={{ backgroundColor: "var(--color-navy)" }}>
                    {chart.headers.map((h) => <th key={h} style={{ fontFamily: "var(--font-sans)", fontWeight: 800, fontSize: "0.68rem", letterSpacing: "0.14em", textTransform: "uppercase", color: "var(--color-cream)", padding: "0.875rem 1rem", textAlign: "left" }}>{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {chart.rows.map((row, i) => (
                    <tr key={i} style={{ backgroundColor: i % 2 === 0 ? "var(--color-cream)" : "var(--color-mist)" }}>
                      {row.map((cell, j) => <td key={j} style={{ fontFamily: "var(--font-sans)", fontWeight: j === 0 ? 800 : 600, fontSize: "0.82rem", color: "var(--color-navy)", padding: "0.875rem 1rem", borderBottom: "1px solid var(--color-border)" }}>{cell}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}

        {/* Fit Guide */}
        <div>
          <h2 style={{ fontFamily: "var(--font-heading)", fontSize: "2rem", fontWeight: 600, color: "var(--color-navy)", marginBottom: "1.5rem" }}>Fit Guide</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: "1.25rem" }} className="fit-grid">
            {FITS.map((f) => (
              <div key={f.name} style={{ padding: "2rem", backgroundColor: "var(--color-mist)", borderTop: "3px solid var(--color-navy)" }}>
                <h3 style={{ fontFamily: "var(--font-sans)", fontWeight: 900, fontSize: "0.78rem", letterSpacing: "0.16em", textTransform: "uppercase", color: "var(--color-navy)", marginBottom: "0.75rem" }}>{f.name}</h3>
                <p style={{ fontFamily: "var(--font-sans)", fontSize: "0.82rem", color: "#4B5563", lineHeight: 1.7 }}>{f.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </div>

    </div>
  );
}
