"use client";
/**
 * Browser side of Meta tracking.
 *
 *  - Nothing loads and nothing is sent until the visitor accepts the cookie banner.
 *  - Every event gets one event id. The same id goes to the Pixel (eventID) and to our server
 *    (/api/meta/event -> Conversions API), so Meta counts the pair once (deduplication).
 */
import { META_PIXEL_ID, META_CURRENCY, metaContentId, rupees, type ContentRef, type MetaCustomData, type MetaEventName } from "./config";

declare global {
  interface Window { fbq?: any; _fbq?: any }
}

/**
 * Tracking is automatic (the site has no cookie banner). The one exception is a visitor whose browser sends the
 * "Global Privacy Control" signal: that is an explicit opt-out and is respected.
 */
export function hasConsent(): boolean {
  if (typeof navigator === "undefined") return false;
  try { return (navigator as any).globalPrivacyControl !== true; } catch { return true; }
}

/** Public pages only: the admin and delivery areas are never tracked. */
export const isTrackedPath = (path: string) => !/^\/(portal-|dev(\/|$)|api(\/|$))/.test(path);

/**
 * Install Meta's standard loader once (idempotent), with consent REVOKED: the Pixel is present on the page (Meta's tools and the
 * Pixel Helper can see it) but sends no events and sets no cookies until the visitor accepts the cookie banner.
 */
export function loadPixel(): boolean {
  if (typeof window === "undefined") return false;
  if (window.fbq) return true;
  const n: any = (window.fbq = function (...args: unknown[]) {
    n.callMethod ? n.callMethod(...args) : n.queue.push(args);
  });
  if (!window._fbq) window._fbq = n;
  n.push = n; n.loaded = true; n.version = "2.0"; n.queue = [];
  const s = document.createElement("script");
  s.async = true;
  s.src = "https://connect.facebook.net/en_US/fbevents.js";
  document.head.appendChild(s);
  window.fbq("consent", "revoke");
  window.fbq("init", META_PIXEL_ID);
  return true;
}

/** Loads the Pixel and, only for a visitor who accepted the cookie banner, switches tracking on. */
export function ensurePixel(): boolean {
  if (typeof window === "undefined" || !loadPixel()) return false;
  if (!hasConsent()) return false;
  if (!window.fbq.__granted) { window.fbq.__granted = true; window.fbq("consent", "grant"); }
  return true;
}

function cookie(name: string): string {
  try {
    for (const part of document.cookie.split(";")) {
      const i = part.indexOf("=");
      if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
  } catch { /* cookies blocked */ }
  return "";
}

/** Meta's browser ids: _fbp (set by the Pixel) and _fbc (the ad click, built from ?fbclid= when the Pixel has not stored it yet). */
export function metaBrowserIds(): { fbp: string; fbc: string } {
  let fbc = cookie("_fbc");
  if (!fbc) {
    try {
      const click = new URLSearchParams(window.location.search).get("fbclid");
      if (click && /^[A-Za-z0-9_-]{8,300}$/.test(click)) fbc = `fb.1.${Date.now()}.${click}`;
    } catch { /* ignore */ }
  }
  return { fbp: cookie("_fbp"), fbc };
}

export function newEventId(name: string): string {
  const rand = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}${Math.random().toString(36).slice(2)}`;
  return `${name}_${rand}`;
}

export interface TrackOptions {
  /** Pass the id of a server-built event (Purchase) so the Pixel and the Conversions API copies match. */
  eventId?: string;
  /** false = Pixel only (never forwarded to the server). */
  server?: boolean;
}

/** Send one event to the Pixel and, with the same event id, to the Conversions API. Returns the event id (or "" when not tracked). */
export function trackMeta(name: MetaEventName, data: MetaCustomData = {}, opts: TrackOptions = {}): string {
  if (typeof window === "undefined" || !hasConsent() || !isTrackedPath(window.location.pathname)) return "";
  if (!ensurePixel()) return "";
  const eventId = opts.eventId || newEventId(name);
  const custom: MetaCustomData = { ...data };
  if (custom.value !== undefined || custom.contents) custom.currency = META_CURRENCY;
  try { window.fbq("track", name, custom, { eventID: eventId }); } catch { /* the Pixel must never break the shop */ }

  if (opts.server !== false && name !== "Purchase") {
    const { fbp, fbc } = metaBrowserIds();
    try {
      fetch("/api/meta/event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: name, id: eventId, url: window.location.href, fbp, fbc, data: custom }),
        keepalive: true,
      }).catch(() => {});
    } catch { /* ignore */ }
  }
  return eventId;
}

// ── Helpers that turn shop objects into Meta's product fields ────────────────────────────────

export interface LineLike extends ContentRef { title: string; pricePaise: number; quantity: number }

export function lineData(lines: LineLike[]): MetaCustomData {
  const contents = lines.map((l) => ({ id: metaContentId(l), quantity: l.quantity, item_price: rupees(l.pricePaise) }));
  return {
    content_ids: contents.map((c) => c.id),
    contents,
    content_type: "product",
    content_name: lines.length === 1 ? lines[0].title : undefined,
    value: rupees(lines.reduce((s, l) => s + l.pricePaise * l.quantity, 0)),
    num_items: lines.reduce((s, l) => s + l.quantity, 0),
  };
}

export function trackAddToCart(lines: LineLike[]): void {
  if (!lines.length) return;
  const one = lines.length === 1 ? lines[0] : null;
  trackMeta("AddToCart", { ...lineData(lines), ...(one?.size ? { size: one.size } : {}), ...(one?.color ? { color: one.color } : {}) });
}
