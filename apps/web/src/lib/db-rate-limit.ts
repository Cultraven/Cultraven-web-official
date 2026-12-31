/**
 * Rate limits shared by EVERY server instance, kept in MongoDB (collection "ratelimits").
 *
 * Why: lib/sanitize.ts counts in memory. On Vercel each request can land on a different, short-lived instance, so an attacker
 * gets a fresh counter every time one starts. These counters live in the database instead:
 *  - one document per (key, window): { _id: "<key>|<windowMs>|<window number>", key, n, expireAt }
 *  - the increment is ONE atomic findOneAndUpdate({ $inc }) with upsert, so two simultaneous requests can never both read the same count
 *  - a TTL index on expireAt deletes old windows by itself (the document outlives its window by one minute)
 *  - fixed windows: the worst case at a window edge is twice the limit for a moment, which is fine for logins; a lockout is never skipped
 * If the database cannot answer within 2.5 s the in-memory limiter is used for that call, so a database problem never opens the door
 * completely and never blocks the shop.
 */
import mongoose from "mongoose";
import { connectToDatabase } from "@/lib/db";
import { rateLimit as memRateLimit, rateLimitPeek as memPeek, recordHit as memRecord, resetRateLimit as memReset, type RateResult } from "@/lib/sanitize";

/** The few collection methods used (so tests can plug in a fake). */
export interface RateCollection {
  findOneAndUpdate(filter: any, update: any, options: any): Promise<any>;
  findOne(filter: any, options?: any): Promise<any>;
  updateOne(filter: any, update: any, options: any): Promise<any>;
  deleteMany(filter: any): Promise<any>;
  createIndex(spec: any, options?: any): Promise<any>;
}

const KEY_MAX = 200;
const DB_TIMEOUT_MS = 2_500;
let override: RateCollection | null = null;
let indexesFor: RateCollection | null = null;
/** Tests only. */
export function _useRateCollection(c: RateCollection | null) { override = c; indexesFor = null; }

async function collection(): Promise<RateCollection> {
  if (override) return override;
  await connectToDatabase();
  const db = mongoose.connection.db;
  if (!db) throw new Error("database not ready");
  const c = db.collection("ratelimits") as unknown as RateCollection;
  if (indexesFor !== c) {
    indexesFor = c;
    void c.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {});
    void c.createIndex({ key: 1 }).catch(() => {});
  }
  return c;
}

const withTimeout = <T,>(p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("rate-limit database timeout")), DB_TIMEOUT_MS))]);

const windowOf = (now: number, windowMs: number) => Math.floor(now / windowMs);
const idOf = (key: string, windowMs: number, w: number) => `${key.slice(0, KEY_MAX)}|${windowMs}|${w}`;
const expiry = (w: number, windowMs: number) => new Date((w + 1) * windowMs + 60_000);
const docOf = (r: any) => (r && typeof r === "object" && "value" in r && !("n" in r) ? r.value : r);

async function bump(c: RateCollection, key: string, windowMs: number, now: number): Promise<{ n: number; w: number }> {
  const w = windowOf(now, windowMs);
  const filter = { _id: idOf(key, windowMs, w) };
  const update = { $inc: { n: 1 }, $setOnInsert: { key: key.slice(0, KEY_MAX), expireAt: expiry(w, windowMs) } };
  for (let attempt = 0; ; attempt++) {
    try {
      const doc = docOf(await c.findOneAndUpdate(filter, update, { upsert: true, returnDocument: "after" }));
      return { n: Number(doc?.n ?? 1), w };
    } catch (e: any) {
      // Two first hits of a new window at the same instant: one insert wins, the other gets a duplicate-key error and simply increments.
      if (e?.code === 11000 && attempt < 2) continue;
      throw e;
    }
  }
}

const verdict = (n: number, limit: number, windowMs: number, w: number, now: number): RateResult => ({
  ok: n <= limit,
  remaining: Math.max(0, limit - n),
  retryAfterSec: n > limit ? Math.max(1, Math.ceil(((w + 1) * windowMs - now) / 1000)) : 0,
});

/** Counts one attempt for `key` and says whether it is within `limit` per `windowMs`. */
export async function dbRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): Promise<RateResult> {
  try {
    const c = await withTimeout(collection());
    const { n, w } = await withTimeout(bump(c, key, windowMs, now));
    return verdict(n, limit, windowMs, w, now);
  } catch (e) {
    console.error("[db-rate-limit] falling back to memory:", e instanceof Error ? e.message.slice(0, 100) : "unknown");
    return memRateLimit(key, limit, windowMs, now);
  }
}

/** Looks without counting. Pair with dbRecordHit() to count only FAILED attempts. */
export async function dbRateLimitPeek(key: string, limit: number, windowMs: number, now = Date.now()): Promise<RateResult> {
  try {
    const c = await withTimeout(collection());
    const w = windowOf(now, windowMs);
    const doc = docOf(await withTimeout(c.findOne({ _id: idOf(key, windowMs, w) })));
    const n = Number(doc?.n ?? 0);
    return { ok: n < limit, remaining: Math.max(0, limit - n), retryAfterSec: n >= limit ? Math.max(1, Math.ceil(((w + 1) * windowMs - now) / 1000)) : 0 };
  } catch (e) {
    console.error("[db-rate-limit] peek fell back to memory:", e instanceof Error ? e.message.slice(0, 100) : "unknown");
    return memPeek(key, limit, windowMs, now);
  }
}

/** Counts one attempt without checking (a failed login). Never throws. */
export async function dbRecordHit(key: string, windowMs: number, now = Date.now()): Promise<void> {
  try {
    const c = await withTimeout(collection());
    await withTimeout(bump(c, key, windowMs, now));
  } catch (e) {
    console.error("[db-rate-limit] record fell back to memory:", e instanceof Error ? e.message.slice(0, 100) : "unknown");
    memRecord(key, windowMs, now);
  }
}

/** Forgets a key (after a successful login or a password reset). Never throws. */
export async function dbResetRateLimit(key: string): Promise<void> {
  memReset(key);
  try {
    const c = await withTimeout(collection());
    await withTimeout(c.deleteMany({ key: key.slice(0, KEY_MAX) }));
  } catch (e) {
    console.error("[db-rate-limit] reset failed:", e instanceof Error ? e.message.slice(0, 100) : "unknown");
  }
}
