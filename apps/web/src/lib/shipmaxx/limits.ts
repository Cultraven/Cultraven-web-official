/**
 * Business limits (rules file, section 2). Server-side only. The owner approved the SUGGESTED starting values on 2026-12-30;
 * each can be overridden with an environment variable without a code change.
 *
 * The COD value cap and the per-line quantity cap live in lib/constants.ts (the checkout page needs them too); the rest are read here
 * by lib/cod-rules.ts and lib/cod-otp.ts. AUTO_CREATE_AWB is read in Step 4.
 */
import { COD_MAX_LIMIT, MAX_QTY_PER_LINE } from "@/lib/constants";

const num = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export const LIMITS = {
  /** paise */
  codMaxOrderValuePaise: () => COD_MAX_LIMIT,
  codMaxOpenOrdersPerPhone: () => num("COD_MAX_OPEN_ORDERS_PER_PHONE", 2),
  codMaxOrdersPerPhonePerDay: () => num("COD_MAX_ORDERS_PER_PHONE_PER_DAY", 3),
  codBlockAfterRefusedDeliveries: () => num("COD_BLOCK_AFTER_REFUSED_DELIVERIES", 2),
  maxQuantityPerItem: () => MAX_QTY_PER_LINE,
  otpExpiryMs: () => num("OTP_EXPIRY_MS", 5 * 60_000),
  otpMaxTries: () => num("OTP_MAX_TRIES", 5),
  /** paise */
  lowWalletAlertPaise: () => num("LOW_WALLET_ALERT_PAISE", 100_000),
  maxAwbPerDay: () => num("MAX_AWB_PER_DAY", 50),
  /** Admin approves every AWB. Turning this on needs the owner's written approval (rules, section 13). */
  autoCreateAwb: () => process.env.AUTO_CREATE_AWB === "true",
} as const;

/** ShipMaxx's own limits, from the docs. */
export const SHIPMAXX_LIMITS = {
  requestsPerSecond: 2,
  loginsPer10Min: 2,
  listPageMax: 100,
  bulkManifestMax: 100,
  ndrBulkMax: 10,
  returnValueMaxRupees: 50_000,
} as const;
