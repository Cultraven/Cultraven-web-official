"use client";
/**
 * Meta Pixel: loads on every public page automatically and tracks PageView on every page and every client-side navigation.
 * Mounted once in the root layout. The Pixel itself is installed by lib/meta/pixel.ts.
 */
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { hasConsent, isTrackedPath, loadPixel, trackMeta } from "@/lib/meta/pixel";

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

  return null;
}
