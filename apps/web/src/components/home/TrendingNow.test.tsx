import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: any) => <a href={String(href)} {...rest}>{children}</a> }));
vi.mock("@/components/common/CmsImage", () => ({ default: (p: any) => <img alt={p.alt} src={String(p.src)} /> }));

import { TrendingNow } from "./TrendingNow";

const items = [1, 2, 3, 4, 5, 6].map((n) => ({ id: String(n), title: `Tee ${n}`, href: `/products/tee-${n}`, image: `/uploads/${n}.jpg` }));
let scrollBy: ReturnType<typeof vi.fn>;
let scrollTo: ReturnType<typeof vi.fn>;
let left = 0;

/** jsdom has no layout: pretend the row is 1000px wide with 2000px of cards. */
beforeEach(() => {
  vi.useFakeTimers();
  left = 0;
  scrollBy = vi.fn();
  scrollTo = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get() { return this.classList.contains("trend-grid") ? 2000 : 0; } });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get() { return this.classList.contains("trend-grid") ? 1000 : 0; } });
  Object.defineProperty(HTMLElement.prototype, "scrollLeft", { configurable: true, get: () => left });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 300 });
  (HTMLElement.prototype as any).scrollBy = scrollBy;
  (HTMLElement.prototype as any).scrollTo = scrollTo;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  for (const k of ["scrollWidth", "clientWidth", "scrollLeft", "offsetWidth", "scrollBy", "scrollTo"]) delete (HTMLElement.prototype as any)[k];
});

const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("Trending Now row", () => {
  it("moves on by itself, one card at a time, and goes back to the start from the end", () => {
    render(<TrendingNow heading="Trending Now" items={items} />);
    tick(3500);
    expect(scrollBy).toHaveBeenCalledWith({ left: 300, behavior: "smooth" });
    left = 1000;
    tick(3500);
    expect(scrollTo).toHaveBeenCalledWith({ left: 0, behavior: "smooth" });
  });

  it("the arrows move it both ways, and it then waits before moving by itself again", () => {
    render(<TrendingNow heading="Trending Now" items={items} />);
    left = 600;
    fireEvent.click(screen.getByRole("button", { name: "Previous items" }));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -300, behavior: "smooth" });
    fireEvent.click(screen.getByRole("button", { name: "Next items" }));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 300, behavior: "smooth" });
    scrollBy.mockClear();
    tick(3500);
    expect(scrollBy).not.toHaveBeenCalled();
    tick(7000);
    expect(scrollBy).toHaveBeenCalled();
  });

  it("the pause button stops it", () => {
    render(<TrendingNow heading="Trending Now" items={items} />);
    fireEvent.click(screen.getByRole("button", { name: "Pause auto scrolling" }));
    tick(20000);
    expect(scrollBy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Start auto scrolling" })).toBeTruthy();
  });

  it("shows every card with its link, and no arrows when everything already fits", () => {
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 0 });
    render(<TrendingNow heading="Trending Now" items={items} />);
    expect(screen.getAllByRole("link")).toHaveLength(6);
    expect(screen.queryByRole("button", { name: "Next items" })).toBeNull();
    tick(20000);
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
