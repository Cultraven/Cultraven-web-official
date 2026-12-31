/**
 * ShipMaxx settings. Everything comes from SERVER environment variables (never NEXT_PUBLIC_*, never from a request).
 * The values are entered by the owner in the hosting dashboard; nothing secret is ever kept in the repository.
 */
import { ShipmaxxError } from "./errors";

/** The only hosts the docs name. A typo or a poisoned setting can't point our credentials anywhere else. */
export const ALLOWED_HOSTS = ["appapi.shipmaxx360.com", "appapi.losung360.com"] as const;

export interface ShipmaxxConfig {
  /** e.g. https://appapi.shipmaxx360.com/external/v1 (no trailing slash) */
  baseUrl: string;
  email: string;
  password: string;
}

const clean = (v: string | undefined) => (v ?? "").trim().replace(/^["']+|["']+$/g, "").trim();

export function parseBaseUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new ShipmaxxError("config", "SHIPMAXX_BASE_URL is not a valid address"); }
  if (u.protocol !== "https:") throw new ShipmaxxError("config", "SHIPMAXX_BASE_URL must start with https://");
  if (u.username || u.password || u.search || u.hash) throw new ShipmaxxError("config", "SHIPMAXX_BASE_URL must be a plain address");
  if (!(ALLOWED_HOSTS as readonly string[]).includes(u.hostname.toLowerCase())) throw new ShipmaxxError("config", `SHIPMAXX_BASE_URL host must be one of: ${ALLOWED_HOSTS.join(", ")}`);
  const path = u.pathname.replace(/\/+$/, "");
  if (path !== "/external/v1") throw new ShipmaxxError("config", "SHIPMAXX_BASE_URL must end with /external/v1");
  return `${u.origin}${path}`;
}

/** Reads and checks the settings. Throws a "config" error naming the missing variable (never its value). */
export function getShipmaxxConfig(env: NodeJS.ProcessEnv = process.env): ShipmaxxConfig {
  const base = clean(env.SHIPMAXX_BASE_URL);
  const email = clean(env.SHIPMAXX_EMAIL);
  const password = env.SHIPMAXX_PASSWORD ?? ""; // not trimmed: a password may legitimately contain spaces
  const missing = [!base && "SHIPMAXX_BASE_URL", !email && "SHIPMAXX_EMAIL", !password && "SHIPMAXX_PASSWORD"].filter(Boolean);
  if (missing.length) throw new ShipmaxxError("config", `ShipMaxx is not set up: missing ${missing.join(", ")}`);
  return { baseUrl: parseBaseUrl(base), email, password };
}

/** True when the three login settings are present (does not validate them). Safe for "is shipping set up?" checks. */
export function isShipmaxxConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(clean(env.SHIPMAXX_BASE_URL) && clean(env.SHIPMAXX_EMAIL) && env.SHIPMAXX_PASSWORD);
}

function intEnv(name: string, env: NodeJS.ProcessEnv): number {
  const raw = clean(env[name]);
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n <= 0) throw new ShipmaxxError("config", `ShipMaxx is not set up: ${name} must be a whole number`);
  return n;
}
/** Our channel in ShipMaxx (needed from Step 3, when orders are created). */
export const getChannelId = (env: NodeJS.ProcessEnv = process.env) => intEnv("SHIPMAXX_CHANNEL_ID", env);
/** Our pickup warehouse in ShipMaxx (needed from Step 3). */
export const getPickupAddressId = (env: NodeJS.ProcessEnv = process.env) => intEnv("SHIPMAXX_PICKUP_ADDRESS_ID", env);

/**
 * Where parcels leave from (the owner chose to use our own address as the warehouse: 162 Jay Shri Nagar, Indore 452005).
 * Used for delivery quotes. Can be overridden with SHIPMAXX_SOURCE_PINCODE if the pickup address ever changes.
 */
export const DEFAULT_SOURCE_PINCODE = "452005";
export function getSourcePincode(env: NodeJS.ProcessEnv = process.env): string {
  const v = clean(env.SHIPMAXX_SOURCE_PINCODE);
  return /^[1-9]\d{5}$/.test(v) ? v : DEFAULT_SOURCE_PINCODE;
}
