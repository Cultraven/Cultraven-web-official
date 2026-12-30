/**
 * Errors from the ShipMaxx client. Messages are SAFE to show to an admin: they never contain the password, the token,
 * or full phone numbers / emails (see maskPii).
 *
 * `outcomeUnknown` is true when we cannot tell whether ShipMaxx did the work (a write that timed out, lost the
 * connection or got a 5xx). The caller must then CHECK before doing anything again - never retry blindly (rules sec. 7).
 */
export type ShipmaxxErrorKind =
  | "config" // our own settings are missing or wrong
  | "auth" // 401 / login failed
  | "forbidden" // 403 (KYC not approved, account inactive, wrong company)
  | "not_found" // 404
  | "conflict" // 409 (e.g. order already has an active shipment)
  | "validation" // 422
  | "business" // 400 (e.g. insufficient wallet)
  | "rate_limit" // 429, or our own queue / login budget is full
  | "timeout"
  | "network"
  | "server" // 5xx
  | "bad_response"; // not what the docs promise (e.g. HTML instead of JSON)

export interface ShipmaxxErrorOptions {
  status?: number;
  /** Server's explanation, masked and cut short. */
  detail?: string;
  outcomeUnknown?: boolean;
  /** An admin should be told (login keeps failing, credentials wrong, ...). */
  alert?: boolean;
  retryAfterMs?: number;
}

export class ShipmaxxError extends Error {
  readonly kind: ShipmaxxErrorKind;
  readonly status?: number;
  readonly detail?: string;
  readonly outcomeUnknown: boolean;
  readonly alert: boolean;
  readonly retryAfterMs?: number;

  constructor(kind: ShipmaxxErrorKind, message: string, o: ShipmaxxErrorOptions = {}) {
    super(message);
    this.name = "ShipmaxxError";
    this.kind = kind;
    this.status = o.status;
    this.detail = o.detail;
    this.outcomeUnknown = o.outcomeUnknown ?? false;
    this.alert = o.alert ?? false;
    this.retryAfterMs = o.retryAfterMs;
  }
}

/** Hides what must not reach logs, error messages or admin screens: tokens, emails, long digit runs (phones, AWBs are kept short-visible). */
export function maskPii(input: unknown, max = 300): string {
  const s = typeof input === "string" ? input : (() => { try { return JSON.stringify(input) ?? ""; } catch { return ""; } })();
  return s
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[token]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\b\d{10,}\b/g, (m) => `${"*".repeat(m.length - 4)}${m.slice(-4)}`)
    .slice(0, max);
}

/** Pulls a short, masked explanation out of a ShipMaxx error body ({ detail } | { message } | { errors: {...} }). */
export function explainBody(body: unknown): string {
  if (typeof body === "string") return maskPii(body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
  if (!body || typeof body !== "object") return "";
  const b = body as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof b.detail === "string") parts.push(b.detail);
  else if (Array.isArray(b.detail)) parts.push(b.detail.map((d: any) => (typeof d === "string" ? d : [d?.loc?.join?.("."), d?.msg].filter(Boolean).join(": "))).join("; "));
  if (typeof b.message === "string") parts.push(b.message);
  if (b.errors && typeof b.errors === "object") parts.push(Object.entries(b.errors as Record<string, unknown>).map(([k, v]) => `${k}: ${String(v)}`).join("; "));
  return maskPii(parts.filter(Boolean).join(" - "));
}

export function kindForStatus(status: number): ShipmaxxErrorKind {
  if (status === 400) return "business";
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 422) return "validation";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  return "bad_response";
}
