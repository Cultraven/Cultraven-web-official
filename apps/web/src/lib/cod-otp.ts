/**
 * Cash on Delivery confirmation by a 6-digit code sent by EMAIL (the owner chose email OTP on 2026-12-30; there is no SMS service).
 * Rules kept (SHIPMAXX_SECURITY_RULES.md, section 6): the code expires, works once, is stored only as a keyed hash, and sending and
 * trying are both limited. Server only.
 *
 * Flow: send() -> customer reads the email -> verify() returns a short-lived signed `codToken` tied to this customer, email and phone
 * -> the order route checks the token and consumes it atomically when the order is created. No half-made COD orders exist.
 *
 * Honest limit: an email code proves the customer controls the EMAIL address, not the phone number. The phone is bound into the token.
 */
import crypto from "crypto";
import mongoose from "mongoose";
import { connectToDatabase } from "@/lib/db";
import { CodOtp } from "@/lib/models/CodOtp";
import { LIMITS } from "@/lib/shipmaxx/limits";

export class OtpError extends Error {
  constructor(readonly code: "TOO_SOON" | "TOO_MANY" | "NOT_FOUND" | "WRONG" | "LOCKED" | "TOKEN_INVALID" | "TOKEN_USED", message: string, readonly retryAfterSec = 0, readonly triesLeft?: number) {
    super(message);
    this.name = "OtpError";
  }
}

export interface OtpRecord { id: string; userId: string; email: string; phone: string; codeHash: string; ip: string; tries: number; expiresAt: Date; createdAt: Date; verifiedAt: Date | null; consumedAt: Date | null }

export interface OtpStore {
  newId(): string;
  countSince(by: { userId?: string; phone?: string; ip?: string }, since: Date): Promise<number>;
  latestCreatedAt(userId: string): Promise<Date | null>;
  supersedeActive(userId: string, now: Date): Promise<void>;
  insert(rec: Omit<OtpRecord, "tries" | "verifiedAt" | "consumedAt">): Promise<void>;
  findActive(userId: string, email: string, phone: string, now: Date): Promise<OtpRecord | null>;
  /** Adds one try, only while tries < max and not yet verified. null = no more tries. */
  bumpTries(id: string, max: number): Promise<OtpRecord | null>;
  markVerified(id: string, now: Date): Promise<boolean>;
  get(id: string): Promise<OtpRecord | null>;
  /** Atomic: succeeds once, only for a verified, unused code. */
  consume(id: string, now: Date): Promise<boolean>;
  unconsume(id: string): Promise<void>;
}

const HOUR = 3_600_000;
export const SEND_COOLDOWN_MS = 30_000;
export const MAX_SENDS_PER_USER_PER_HOUR = 5;
export const MAX_SENDS_PER_PHONE_PER_HOUR = 5;
export const MAX_SENDS_PER_IP_PER_HOUR = 10;
export const TOKEN_TTL_MS = 15 * 60_000;

function secret(): string {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET is not set");
  return s;
}
const hashCode = (id: string, code: string) => crypto.createHmac("sha256", secret()).update(`cod-otp:${id}:${code}`).digest("hex");
const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export interface Ctx { userId: string; email: string; phone: string }
const norm = (c: Ctx): Ctx => ({ userId: c.userId, email: c.email.trim().toLowerCase(), phone: c.phone.trim() });

export interface SendDeps { store?: OtpStore; now?: () => Date; random?: () => number }

/** Creates a new code (replacing any older one) and returns it so the caller can email it. Throws OtpError when sending too often. */
export async function createOtp(ctx0: Ctx, ip: string, deps: SendDeps = {}): Promise<{ code: string; expiresAt: Date }> {
  const store = deps.store ?? createMongoOtpStore();
  const now = (deps.now ?? (() => new Date()))();
  const ctx = norm(ctx0);

  const last = await store.latestCreatedAt(ctx.userId);
  if (last && now.getTime() - last.getTime() < SEND_COOLDOWN_MS) {
    throw new OtpError("TOO_SOON", "Please wait a few seconds before asking for another code.", Math.ceil((SEND_COOLDOWN_MS - (now.getTime() - last.getTime())) / 1000));
  }
  const since = new Date(now.getTime() - HOUR);
  const [u, p, i] = await Promise.all([
    store.countSince({ userId: ctx.userId }, since),
    store.countSince({ phone: ctx.phone }, since),
    ip ? store.countSince({ ip }, since) : Promise.resolve(0),
  ]);
  if (u >= MAX_SENDS_PER_USER_PER_HOUR || p >= MAX_SENDS_PER_PHONE_PER_HOUR || i >= MAX_SENDS_PER_IP_PER_HOUR) {
    throw new OtpError("TOO_MANY", "Too many codes requested. Please try again in an hour, or pay online.", 3600);
  }

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const id = store.newId();
  const expiresAt = new Date(now.getTime() + LIMITS.otpExpiryMs());
  await store.supersedeActive(ctx.userId, now);
  await store.insert({ id, userId: ctx.userId, email: ctx.email, phone: ctx.phone, codeHash: hashCode(id, code), ip, expiresAt, createdAt: now });
  return { code, expiresAt };
}

interface TokenPayload { v: 1; uid: string; email: string; phone: string; jti: string; exp: number }
const sign = (p: TokenPayload) => { const b = Buffer.from(JSON.stringify(p)).toString("base64url"); return `${b}.${crypto.createHmac("sha256", secret()).update(`cod-token:${b}`).digest("base64url")}`; };

/** Checks a code. Returns a signed token that the order route accepts once. */
export async function verifyOtp(ctx0: Ctx, code: string, deps: SendDeps = {}): Promise<{ token: string }> {
  const store = deps.store ?? createMongoOtpStore();
  const now = (deps.now ?? (() => new Date()))();
  const ctx = norm(ctx0);
  if (!/^\d{6}$/.test(code)) throw new OtpError("WRONG", "Enter the 6-digit code from your email.");

  const rec = await store.findActive(ctx.userId, ctx.email, ctx.phone, now);
  if (!rec) throw new OtpError("NOT_FOUND", "That code has expired. Please ask for a new one.");
  const max = LIMITS.otpMaxTries();
  const bumped = await store.bumpTries(rec.id, max);
  if (!bumped) throw new OtpError("LOCKED", "Too many wrong tries. Please ask for a new code.");
  if (!safeEq(hashCode(rec.id, code), rec.codeHash)) {
    throw new OtpError("WRONG", "That code isn't right.", 0, Math.max(0, max - bumped.tries));
  }
  if (!(await store.markVerified(rec.id, now))) throw new OtpError("NOT_FOUND", "That code has already been used. Please ask for a new one.");
  return { token: sign({ v: 1, uid: ctx.userId, email: ctx.email, phone: ctx.phone, jti: rec.id, exp: now.getTime() + TOKEN_TTL_MS }) };
}

/** Is this token valid for THIS customer, email and phone, and still unused? (Does not use it up.) */
export async function checkCodToken(token: string | undefined, ctx0: Ctx, deps: SendDeps = {}): Promise<{ jti: string }> {
  const store = deps.store ?? createMongoOtpStore();
  const now = (deps.now ?? (() => new Date()))();
  const ctx = norm(ctx0);
  const bad = () => new OtpError("TOKEN_INVALID", "Please confirm your Cash on Delivery order with the code we email you.");
  if (!token || typeof token !== "string" || token.length > 600) throw bad();
  const [b, sig] = token.split(".");
  if (!b || !sig) throw bad();
  let payload: TokenPayload;
  try {
    const expected = crypto.createHmac("sha256", secret()).update(`cod-token:${b}`).digest("base64url");
    if (!safeEq(sig, expected)) throw bad();
    payload = JSON.parse(Buffer.from(b, "base64url").toString("utf8"));
  } catch { throw bad(); }
  if (payload.v !== 1 || payload.exp < now.getTime() || payload.uid !== ctx.userId || payload.email !== ctx.email || payload.phone !== ctx.phone) throw bad();
  const rec = await store.get(payload.jti);
  if (!rec || !rec.verifiedAt) throw bad();
  if (rec.consumedAt) throw new OtpError("TOKEN_USED", "That code was already used for an order. Please confirm again.");
  return { jti: payload.jti };
}

export const consumeCodToken = (jti: string, deps: SendDeps = {}) => (deps.store ?? createMongoOtpStore()).consume(jti, (deps.now ?? (() => new Date()))());
export const releaseCodToken = (jti: string, deps: SendDeps = {}) => (deps.store ?? createMongoOtpStore()).unconsume(jti);

// ── Database store ─────────────────────────────────────────────────────────────

const toRec = (d: any): OtpRecord => ({ id: String(d._id), userId: d.userId, email: d.email, phone: d.phone, codeHash: d.codeHash, ip: d.ip ?? "", tries: d.tries ?? 0, expiresAt: d.expiresAt, createdAt: d.createdAt, verifiedAt: d.verifiedAt ?? null, consumedAt: d.consumedAt ?? null });

export function createMongoOtpStore(): OtpStore {
  return {
    newId: () => String(new mongoose.Types.ObjectId()),
    async countSince(by, since) { await connectToDatabase(); return CodOtp.countDocuments({ ...by, createdAt: { $gte: since } }); },
    async latestCreatedAt(userId) { await connectToDatabase(); const d: any = await CodOtp.findOne({ userId }).sort({ createdAt: -1 }).select("createdAt").lean(); return d?.createdAt ?? null; },
    async supersedeActive(userId, now) { await connectToDatabase(); await CodOtp.updateMany({ userId, verifiedAt: null, supersededAt: null }, { $set: { supersededAt: now } }); },
    async insert(rec) { await connectToDatabase(); await CodOtp.create({ _id: rec.id, userId: rec.userId, email: rec.email, phone: rec.phone, codeHash: rec.codeHash, ip: rec.ip, expiresAt: rec.expiresAt }); },
    async findActive(userId, email, phone, now) {
      await connectToDatabase();
      const d = await CodOtp.findOne({ userId, email, phone, verifiedAt: null, supersededAt: null, expiresAt: { $gt: now } }).sort({ createdAt: -1 }).lean();
      return d ? toRec(d) : null;
    },
    async bumpTries(id, max) {
      await connectToDatabase();
      const d = await CodOtp.findOneAndUpdate({ _id: id, verifiedAt: null, tries: { $lt: max } }, { $inc: { tries: 1 } }, { new: true }).lean();
      return d ? toRec(d) : null;
    },
    async markVerified(id, now) { await connectToDatabase(); const r = await CodOtp.updateOne({ _id: id, verifiedAt: null }, { $set: { verifiedAt: now } }); return r.modifiedCount === 1; },
    async get(id) { await connectToDatabase(); const d = await CodOtp.findById(id).lean(); return d ? toRec(d) : null; },
    async consume(id, now) { await connectToDatabase(); const r = await CodOtp.updateOne({ _id: id, verifiedAt: { $ne: null }, consumedAt: null }, { $set: { consumedAt: now } }); return r.modifiedCount === 1; },
    async unconsume(id) { await connectToDatabase(); await CodOtp.updateOne({ _id: id }, { $set: { consumedAt: null } }); },
  };
}

// ── In-memory store (tests) ────────────────────────────────────────────────────

export function createMemoryOtpStore(): OtpStore & { rows: Map<string, OtpRecord & { superseded?: boolean }> } {
  const rows = new Map<string, OtpRecord & { superseded?: boolean }>();
  let n = 0;
  return {
    rows,
    newId: () => `otp${++n}`,
    async countSince(by, since) { return [...rows.values()].filter((r) => r.createdAt >= since && (by.userId === undefined || r.userId === by.userId) && (by.phone === undefined || r.phone === by.phone) && (by.ip === undefined || r.ip === by.ip)).length; },
    async latestCreatedAt(userId) { const l = [...rows.values()].filter((r) => r.userId === userId).map((r) => r.createdAt.getTime()); return l.length ? new Date(Math.max(...l)) : null; },
    async supersedeActive(userId) { for (const r of rows.values()) if (r.userId === userId && !r.verifiedAt) r.superseded = true; },
    async insert(rec) { rows.set(rec.id, { ...rec, tries: 0, verifiedAt: null, consumedAt: null }); },
    async findActive(userId, email, phone, now) { return [...rows.values()].filter((r) => r.userId === userId && r.email === email && r.phone === phone && !r.verifiedAt && !r.superseded && r.expiresAt > now).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null; },
    async bumpTries(id, max) { const r = rows.get(id); if (!r || r.verifiedAt || r.tries >= max) return null; r.tries++; return { ...r }; },
    async markVerified(id, now) { const r = rows.get(id); if (!r || r.verifiedAt) return false; r.verifiedAt = now; return true; },
    async get(id) { const r = rows.get(id); return r ? { ...r } : null; },
    async consume(id, now) { const r = rows.get(id); if (!r || !r.verifiedAt || r.consumedAt) return false; r.consumedAt = now; return true; },
    async unconsume(id) { const r = rows.get(id); if (r) r.consumedAt = null; },
  };
}
