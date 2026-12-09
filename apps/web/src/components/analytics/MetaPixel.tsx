"use client";
/**
 * Meta Pixel: loads after the visitor accepts the cookie banner and tracks PageView on every page and every client-side navigation.
 * Mounted once in the root layout. The Pixel itself is installed by lib/meta/pixel.ts.
 */
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { ensurePixel, hasConsent, isTrackedPath, loadPixel, trackMeta } from "@/lib/meta/pixel";

export function MetaPixel() {
  const path = usePathname() ?? "/";
  const last = useRef("");

  const pageView = (p: string) => {
    if (!isTrackedPath(p) || last.current === p) return; // one PageView per page, even if React runs the effect twice
    if (!hasConsent()) return;
    last.current = p;
    trackMeta("PageView");
  };

  // The Pixel is on every public page from the first visit (silent until the banner is accepted)
  useEffect(() => { if (isTrackedPath(path)) loadPixel(); }, [path]);

  // every page / client-side navigation
  useEffect(() => { pageView(path); }, [path]); // eslint-disable-line react-hooks/exhaustive-deps

  // the visitor accepts the banner on this page: start now and count the page they are on
  useEffect(() => {
    const onConsent = (e: Event) => {
      if ((e as CustomEvent).detail?.accepted) { ensurePixel(); pageView(window.location.pathname); }
    };
    window.addEventListener("cookie_consent", onConsent);
    return () => window.removeEventListener("cookie_consent", onConsent);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}
