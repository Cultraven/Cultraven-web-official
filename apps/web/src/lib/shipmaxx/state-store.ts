/**
 * Shared state for the ShipMaxx client: the cached login token, the "one login at a time" lock, the login budget, the
 * 2-requests-per-second slot counter and the alert throttle.
 *
 * It lives in the DATABASE (collection `shipmaxx_state`) because the site runs as many short-lived server instances:
 * an in-memory token or limiter would be per instance, and ShipMaxx's limits are per company (rules, section 3).
 * The token is stored ENCRYPTED (lib/secret-box). Nothing here is ever sent to the browser.
 */
import mongoose from "mongoose";
import { connectToDatabase } from "@/lib/db";

export interface TokenRecord {
  /** AES-GCM encrypted token (never the plain token). */
  enc: string;
  /** Short fingerprint of the plain token, to tell "the token I used" from "a newer one". */
  hash: string;
  expiresAt: number;
}

export interface StateStore {
  /** Atomically books the next free request slot; returns how many ms to wait before using it. */
  reserveSlot(intervalMs: number, now: number): Promise<number>;
  getToken(): Promise<TokenRecord | null>;
  saveToken(rec: TokenRecord): Promise<void>;
  /** Forgets the token, but only if it is still the one with this hash (a newer one is left alone). */
  clearToken(hash: string): Promise<void>;
  tryLock(owner: string, ttlMs: number, now: number): Promise<boolean>;
  unlock(owner: string): Promise<void>;
  /** Logins in the last `windowMs`, and until when logins are blocked (after a 429). */
  loginState(now: number, windowMs: number): Promise<{ recent: number; oldest: number | null; blockedUntil: number }>;
  recordLogin(now: number): Promise<void>;
  blockLogins(untilMs: number): Promise<void>;
  /** Atomically takes one of today's `max` AWB slots. false = the daily limit is used up. */
  takeDailyAwb(day: string, max: number): Promise<boolean>;
  /** Gives the slot back (the AWB was definitely not created). */
  giveBackDailyAwb(day: string): Promise<void>;
  /** true = this alert may be sent now (and the gap timer starts); false = one was sent recently. */
  throttleAlert(kind: string, now: number, minGapMs: number): Promise<boolean>;
}

// ── Database implementation ────────────────────────────────────────────────────

const COLLECTION = "shipmaxx_state";
const DUPLICATE_KEY = 11000;

async function col() {
  await connectToDatabase();
  return mongoose.connection.collection<{ _id: string } & Record<string, any>>(COLLECTION);
}

export function createMongoStore(): StateStore {
  return {
    async reserveSlot(intervalMs, now) {
      const c = await col();
      // One atomic step: the new "next free slot" = max(old next slot, now) + interval. The document BEFORE the change tells us
      // when our slot starts. Two instances can never get the same slot.
      const before = await c.findOneAndUpdate(
        { _id: "slot" },
        [{ $set: { nextSlotAt: { $add: [{ $max: [{ $ifNull: ["$nextSlotAt", 0] }, now] }, intervalMs] } } }],
        { upsert: true, returnDocument: "before" }
      );
      const start = Math.max(Number((before as any)?.nextSlotAt ?? 0), now);
      return Math.max(0, start - now);
    },
    async getToken() {
      const d = await (await col()).findOne({ _id: "auth" });
      return d?.tokenEnc && d.tokenHash && d.tokenExpiresAt ? { enc: d.tokenEnc, hash: d.tokenHash, expiresAt: Number(d.tokenExpiresAt) } : null;
    },
    async saveToken(rec) {
      await (await col()).updateOne({ _id: "auth" }, { $set: { tokenEnc: rec.enc, tokenHash: rec.hash, tokenExpiresAt: rec.expiresAt } }, { upsert: true });
    },
    async clearToken(hash) {
      await (await col()).updateOne({ _id: "auth", tokenHash: hash }, { $unset: { tokenEnc: "", tokenHash: "", tokenExpiresAt: "" } });
    },
    async tryLock(owner, ttlMs, now) {
      try {
        const r = await (await col()).updateOne(
          { _id: "auth", $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lte: now } }] },
          { $set: { lockOwner: owner, lockUntil: now + ttlMs } },
          { upsert: true }
        );
        return r.modifiedCount === 1 || r.upsertedCount === 1;
      } catch (e: any) {
        if (e?.code === DUPLICATE_KEY) return false; // the document exists and its lock is still held
        throw e;
      }
    },
    async unlock(owner) {
      await (await col()).updateOne({ _id: "auth", lockOwner: owner }, { $set: { lockUntil: 0 } });
    },
    async loginState(now, windowMs) {
      const d = await (await col()).findOne({ _id: "auth" });
      const times: number[] = (Array.isArray(d?.logins) ? d!.logins : []).map(Number).filter((t) => now - t < windowMs);
      return { recent: times.length, oldest: times.length ? Math.min(...times) : null, blockedUntil: Number(d?.loginBlockedUntil ?? 0) };
    },
    async recordLogin(now) {
      await (await col()).updateOne({ _id: "auth" }, { $push: { logins: { $each: [now], $slice: -10 } } as any }, { upsert: true });
    },
    async blockLogins(untilMs) {
      await (await col()).updateOne({ _id: "auth" }, { $max: { loginBlockedUntil: untilMs } }, { upsert: true });
    },
    async takeDailyAwb(day, max) {
      if (max <= 0) return false;
      try {
        const r = await (await col()).updateOne({ _id: `awb:${day}`, $or: [{ count: { $exists: false } }, { count: { $lt: max } }] }, { $inc: { count: 1 } }, { upsert: true });
        return r.modifiedCount === 1 || r.upsertedCount === 1;
      } catch (e: any) {
        if (e?.code === DUPLICATE_KEY) return false; // the day's counter exists and is already at the limit
        throw e;
      }
    },
    async giveBackDailyAwb(day) {
      await (await col()).updateOne({ _id: `awb:${day}`, count: { $gt: 0 } }, { $inc: { count: -1 } });
    },
    async throttleAlert(kind, now, minGapMs) {
      try {
        const r = await (await col()).updateOne(
          { _id: `alert:${kind}`, $or: [{ at: { $exists: false } }, { at: { $lte: now - minGapMs } }] },
          { $set: { at: now } },
          { upsert: true }
        );
        return r.modifiedCount === 1 || r.upsertedCount === 1;
      } catch (e: any) {
        if (e?.code === DUPLICATE_KEY) return false;
        throw e;
      }
    },
  };
}

// ── In-memory implementation (tests only: same behaviour, no database) ─────────

export function createMemoryStore(): StateStore & { _dump(): Record<string, unknown> } {
  let nextSlotAt = 0;
  let token: TokenRecord | null = null;
  let lockOwner = "";
  let lockUntil = 0;
  let logins: number[] = [];
  let blockedUntil = 0;
  const alerts = new Map<string, number>();
  const awbDays = new Map<string, number>();
  return {
    async reserveSlot(intervalMs, now) {
      const start = Math.max(nextSlotAt, now);
      nextSlotAt = start + intervalMs;
      return start - now;
    },
    async getToken() { return token ? { ...token } : null; },
    async saveToken(rec) { token = { ...rec }; },
    async clearToken(hash) { if (token?.hash === hash) token = null; },
    async tryLock(owner, ttlMs, now) {
      if (lockUntil > now) return false;
      lockOwner = owner; lockUntil = now + ttlMs; return true;
    },
    async unlock(owner) { if (lockOwner === owner) lockUntil = 0; },
    async loginState(now, windowMs) {
      const recent = logins.filter((t) => now - t < windowMs);
      return { recent: recent.length, oldest: recent.length ? Math.min(...recent) : null, blockedUntil };
    },
    async recordLogin(now) { logins.push(now); logins = logins.slice(-10); },
    async blockLogins(untilMs) { blockedUntil = Math.max(blockedUntil, untilMs); },
    async takeDailyAwb(day, max) { const n = awbDays.get(day) ?? 0; if (n >= max) return false; awbDays.set(day, n + 1); return true; },
    async giveBackDailyAwb(day) { awbDays.set(day, Math.max(0, (awbDays.get(day) ?? 0) - 1)); },
    async throttleAlert(kind, now, minGapMs) {
      const last = alerts.get(kind);
      if (last !== undefined && last > now - minGapMs) return false;
      alerts.set(kind, now); return true;
    },
    _dump: () => ({ nextSlotAt, token, lockUntil, logins, blockedUntil }),
  };
}
