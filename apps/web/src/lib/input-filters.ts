/**
 * What a person can TYPE or PASTE into a form box. These run on every keystroke, so a letter never even appears in a phone box
 * (the server and lib/address-validation.ts still check everything again: this is only the first line of defence).
 */
import { normalizeMobile } from "./address-validation";

/** Mobile box: digits only, 10 at most. A pasted "+91 98765-43210", "91 98765 43210" or "098765 43210" becomes 9876543210. */
export function mobileInput(raw: string): string {
  const s = String(raw ?? "");
  const looksPasted = /[+\s\-().]/.test(s) || s.replace(/\D/g, "").length > 10;
  return (looksPasted ? normalizeMobile(s.trim()) : s).replace(/\D/g, "").slice(0, 10);
}

/** Digits only (pincodes, OTP boxes), at most `max`. */
export function digitsInput(raw: string, max: number): string {
  return String(raw ?? "").replace(/\D/g, "").slice(0, max);
}

/** A person's name: letters (any language), spaces and . ' - only. No digits or symbols, no leading symbol, no double spaces. */
export function personNameInput(raw: string, max = 50): string {
  return String(raw ?? "")
    .replace(/[^\p{L}\p{M} .'’-]/gu, "")
    .replace(/^[^\p{L}\p{M}]+/u, "")
    .replace(/ {2,}/g, " ")
    .slice(0, max);
}

/** An email address while typing: no spaces or hidden characters, at most 254 characters. */
export function emailInput(raw: string): string {
  return String(raw ?? "").replace(/[\s\u0000-\u001f\u007f]/g, "").slice(0, 254);
}
