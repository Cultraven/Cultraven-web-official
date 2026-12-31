// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ connectToDatabase: async () => undefined }));

import { _useRateCollection, dbRateLimit, dbRateLimitPeek, dbRecordHit, dbResetRateLimit, type RateCollection } from "./db-rate-limit";
import { _clearRateLimits } from "./sanitize";

/** A tiny in-memory stand-in for a MongoDB collection, with the same atomic upsert+$inc behaviour. */
function fakeCollection(opts: { failWith?: Error; dupOnFirst?: boolean } = {}) {
  const rows = new Map<string, any>();
  let dupLeft = opts.dupOnFirst ? 1 : 0;
  const col: RateCollection & { rows: Map<string, any> } = {
    rows,
    async findOneAndUpdate(filter, update, options) {
      if (opts.failWith) throw opts.failWith;
      if (dupLeft > 0 && !rows.has(filter._id)) { dupLeft--; rows.set(filter._id, { _id: filter._id, ...update.$setOnInsert, n: 0 }); const e: any = new Error("E11000 duplicate key"); e.code = 11000; throw e; }
      let r = rows.get(filter._id);
      if (!r) { if (!options.upsert) return null; r = { _id: filter._id, ...update.$setOnInsert, n: 0 }; rows.set(filter._id, r); }
      r.n += update.$inc.n;
      return { ...r };
    },
    async findOne(filter) { if (opts.failWith) throw opts.failWith; const r = rows.get(filter._id); return r ? { ...r } : null; },
    async updateOne() { return {}; },
    async deleteMany(filter) { for (const [k, v] of rows) if (v.key === filter.key) rows.delete(k); return {}; },
    async createIndex() { return "ok"; },
  };
  return col;
}

beforeEach(() => { _clearRateLimits(); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { _useRateCollection(null); vi.restoreAllMocks(); });

const T0 = 1_800_000_000_000;

describe("dbRateLimit (shared, atomic counters)", () => {
  it("allows up to the limit and then blocks, telling how long to wait", async () => {
    _useRateCollection(fakeCollection());
    const out = [];
    for (let i = 0; i < 5; i++) out.push(await dbRateLimit("login:1.2.3.4", 3, 60_000, T0 + i));
    expect(out.map((r) => r.ok)).toEqual([true, true, true, false, false]);
    expect(out[3].retryAfterSec).toBeGreaterThan(0);
    expect(out[0].remaining).toBe(2);
  });

  it("is shared: a second 'server instance' using the same database sees the first one's attempts", async () => {
    const shared = fakeCollection();
    _useRateCollection(shared);
    await dbRateLimit("k", 2, 60_000, T0); await dbRateLimit("k", 2, 60_000, T0);
    _clearRateLimits(); // a fresh instance has an empty memory...
    expect((await dbRateLimit("k", 2, 60_000, T0)).ok).toBe(false); // ...but the database still remembers
  });

  it("counts each key separately and starts again in the next window", async () => {
    _useRateCollection(fakeCollection());
    expect((await dbRateLimit("a", 1, 60_000, T0)).ok).toBe(true);
    expect((await dbRateLimit("a", 1, 60_000, T0 + 1)).ok).toBe(false);
    expect((await dbRateLimit("b", 1, 60_000, T0 + 1)).ok).toBe(true);
    expect((await dbRateLimit("a", 1, 60_000, T0 + 61_000)).ok).toBe(true);
  });

  it("many simultaneous requests are counted exactly (atomic increment)", async () => {
    _useRateCollection(fakeCollection());
    const res = await Promise.all(Array.from({ length: 20 }, () => dbRateLimit("burst", 5, 60_000, T0)));
    expect(res.filter((r) => r.ok)).toHaveLength(5);
    expect(res.filter((r) => !r.ok)).toHaveLength(15);
  });

  it("survives the duplicate-key race when two first hits arrive together", async () => {
    _useRateCollection(fakeCollection({ dupOnFirst: true }));
    const r = await dbRateLimit("race", 3, 60_000, T0);
    expect(r.ok).toBe(true);
  });

  it("documents expire on their own (expireAt is after the window ends)", async () => {
    const col = fakeCollection(); _useRateCollection(col);
    await dbRateLimit("ttl", 3, 60_000, T0);
    const row = [...col.rows.values()][0];
    expect(row.expireAt.getTime()).toBeGreaterThan(T0 + 60_000 - 1);
    expect(row.key).toBe("ttl");
  });

  it("peek / record / reset work together (count only failures, forget after a good login)", async () => {
    _useRateCollection(fakeCollection());
    expect((await dbRateLimitPeek("fail:x", 2, 900_000, T0)).ok).toBe(true);
    await dbRecordHit("fail:x", 900_000, T0); await dbRecordHit("fail:x", 900_000, T0);
    expect((await dbRateLimitPeek("fail:x", 2, 900_000, T0)).ok).toBe(false);
    await dbResetRateLimit("fail:x");
    expect((await dbRateLimitPeek("fail:x", 2, 900_000, T0)).ok).toBe(true);
  });

  it("when the database fails, the in-memory limiter still protects (never wide open, never throws)", async () => {
    _useRateCollection(fakeCollection({ failWith: new Error("db down") }));
    const r = [];
    for (let i = 0; i < 4; i++) r.push((await dbRateLimit("down", 2, 60_000, T0)).ok);
    expect(r).toEqual([true, true, false, false]);
    await expect(dbRecordHit("down", 60_000, T0)).resolves.toBeUndefined();
    await expect(dbRateLimitPeek("down", 2, 60_000, T0)).resolves.toBeTruthy();
  });
});
