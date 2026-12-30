// @vitest-environment node
/** COD email code: expiry, single use, tries, send limits, hashing, and the order-token binding. In-memory store, fake clock. */
import { describe, it, expect, beforeEach } from "vitest";
import { checkCodToken, consumeCodToken, createMemoryOtpStore, createOtp, OtpError, releaseCodToken, SEND_COOLDOWN_MS, TOKEN_TTL_MS, verifyOtp, MAX_SENDS_PER_USER_PER_HOUR } from "./cod-otp";

const ctx = { userId: "u1", email: "Buyer@Example.com", phone: "9826741358" };
let t: number;
let store: ReturnType<typeof createMemoryOtpStore>;
const deps = () => ({ store, now: () => new Date(t) });
const fail = async (p: Promise<unknown>) => (await p.then(() => null, (e) => e)) as OtpError | null;

beforeEach(() => { process.env.SESSION_SECRET = "test-secret-0123456789"; t = 1_800_000_000_000; store = createMemoryOtpStore(); });

describe("creating a code", () => {
  it("makes a 6-digit code that lasts 5 minutes and is never stored in plain text", async () => {
    const { code, expiresAt } = await createOtp(ctx, "1.1.1.1", deps());
    expect(code).toMatch(/^\d{6}$/);
    expect(expiresAt.getTime() - t).toBe(5 * 60_000);
    const row = [...store.rows.values()][0];
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.email).toBe("buyer@example.com"); // normalised
  });

  it("a second code needs a short wait, then replaces the first", async () => {
    const a = await createOtp(ctx, "1.1.1.1", deps());
    const e = await fail(createOtp(ctx, "1.1.1.1", deps()));
    expect(e?.code).toBe("TOO_SOON");
    expect(e?.retryAfterSec).toBeGreaterThan(0);
    t += SEND_COOLDOWN_MS + 1;
    const b = await createOtp(ctx, "1.1.1.1", deps());
    expect((await fail(verifyOtp(ctx, a.code === b.code ? "000000" : a.code, deps())))?.code).toBe("WRONG"); // the old code no longer works
    expect((await verifyOtp(ctx, b.code, deps())).token).toBeTruthy();
  });

  it("limits how many codes one customer, one phone and one IP can ask for in an hour", async () => {
    for (let i = 0; i < MAX_SENDS_PER_USER_PER_HOUR; i++) { await createOtp(ctx, "1.1.1.1", deps()); t += SEND_COOLDOWN_MS + 1; }
    expect((await fail(createOtp(ctx, "1.1.1.1", deps())))?.code).toBe("TOO_MANY");
    // same phone, different customers
    store = createMemoryOtpStore();
    for (let i = 0; i < 5; i++) { await createOtp({ ...ctx, userId: `x${i}` }, `9.9.9.${i}`, deps()); }
    expect((await fail(createOtp({ ...ctx, userId: "x9" }, "9.9.9.9", deps())))?.code).toBe("TOO_MANY");
    // same IP, different customers and phones
    store = createMemoryOtpStore();
    for (let i = 0; i < 10; i++) await createOtp({ userId: `y${i}`, email: `y${i}@e.com`, phone: `98267413${50 + i}` }, "5.5.5.5", deps());
    expect((await fail(createOtp({ userId: "y99", email: "y99@e.com", phone: "9826741399" }, "5.5.5.5", deps())))?.code).toBe("TOO_MANY");
    // an hour later it works again
    t += 3_600_001;
    await createOtp({ userId: "y99", email: "y99@e.com", phone: "9826741399" }, "5.5.5.5", deps());
  });
});

describe("checking a code", () => {
  it("the right code gives a token; the code works only once", async () => {
    const { code } = await createOtp(ctx, "", deps());
    const { token } = await verifyOtp(ctx, code, deps());
    expect(token.split(".").length).toBe(2);
    expect((await fail(verifyOtp(ctx, code, deps())))?.code).toBe("NOT_FOUND");
  });

  it("a wrong code says how many tries are left, and 5 wrong tries lock it (even the right code then)", async () => {
    const { code } = await createOtp(ctx, "", deps());
    const wrong = code === "123456" ? "654321" : "123456";
    const e1 = await fail(verifyOtp(ctx, wrong, deps()));
    expect(e1?.code).toBe("WRONG");
    expect(e1?.triesLeft).toBe(4);
    for (let i = 0; i < 4; i++) await fail(verifyOtp(ctx, wrong, deps()));
    expect((await fail(verifyOtp(ctx, code, deps())))?.code).toBe("LOCKED");
  });

  it("an expired code is refused", async () => {
    const { code } = await createOtp(ctx, "", deps());
    t += 5 * 60_000 + 1;
    expect((await fail(verifyOtp(ctx, code, deps())))?.code).toBe("NOT_FOUND");
  });

  it("anything that is not 6 digits is refused without using a try", async () => {
    const { code } = await createOtp(ctx, "", deps());
    for (const bad of ["", "12345", "1234567", "12345a", " 123456"]) expect((await fail(verifyOtp(ctx, bad, deps())))?.code).toBe("WRONG");
    expect([...store.rows.values()][0].tries).toBe(0);
    await verifyOtp(ctx, code, deps());
  });

  it("another customer, email or phone cannot use someone else's code", async () => {
    const { code } = await createOtp(ctx, "", deps());
    for (const other of [{ ...ctx, userId: "u2" }, { ...ctx, phone: "9826741359" }, { ...ctx, email: "other@example.com" }]) {
      expect((await fail(verifyOtp(other, code, deps())))?.code).toBe("NOT_FOUND");
    }
  });
});

describe("the order token", () => {
  const getToken = async () => { const { code } = await createOtp(ctx, "", deps()); return (await verifyOtp(ctx, code, deps())).token; };

  it("is accepted for the same customer, email and phone", async () => {
    const token = await getToken();
    expect((await checkCodToken(token, ctx, deps())).jti).toBeTruthy();
    expect((await checkCodToken(token, { ...ctx, email: "BUYER@example.com " }, deps())).jti).toBeTruthy(); // case/space only
  });

  it("is refused for anyone or anything else", async () => {
    const token = await getToken();
    for (const other of [{ ...ctx, userId: "u2" }, { ...ctx, phone: "9826741359" }, { ...ctx, email: "x@example.com" }]) {
      expect((await fail(checkCodToken(token, other, deps())))?.code).toBe("TOKEN_INVALID");
    }
  });

  it("is refused when missing, cut, tampered or forged", async () => {
    const token = await getToken();
    const [b, sig] = token.split(".");
    const forgedBody = Buffer.from(JSON.stringify({ v: 1, uid: "u1", email: "buyer@example.com", phone: "9826741358", jti: "otp1", exp: t + 1e9 })).toString("base64url");
    for (const bad of [undefined, "", "abc", b, `${b}.`, `${b}.${sig.slice(0, -2)}xx`, `${forgedBody}.${sig}`, "a".repeat(700)]) {
      expect((await fail(checkCodToken(bad as any, ctx, deps())))?.code).toBe("TOKEN_INVALID");
    }
  });

  it("expires after 15 minutes", async () => {
    const token = await getToken();
    t += TOKEN_TTL_MS + 1;
    expect((await fail(checkCodToken(token, ctx, deps())))?.code).toBe("TOKEN_INVALID");
  });

  it("works for ONE order: the second use is refused, and handing it back makes it usable again", async () => {
    const token = await getToken();
    const { jti } = await checkCodToken(token, ctx, deps());
    expect(await consumeCodToken(jti, deps())).toBe(true);
    expect(await consumeCodToken(jti, deps())).toBe(false);
    expect((await fail(checkCodToken(token, ctx, deps())))?.code).toBe("TOKEN_USED");
    await releaseCodToken(jti, deps());
    expect((await checkCodToken(token, ctx, deps())).jti).toBe(jti);
  });

  it("an unverified code cannot be turned into an order token", async () => {
    const { code } = await createOtp(ctx, "", deps());
    expect(await consumeCodToken([...store.rows.keys()][0], deps())).toBe(false);
    void code;
  });
});
