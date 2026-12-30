// @vitest-environment node
/** The COD code routes: who can call them, what they leak, how errors are shown. Database and email are fakes. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  customer: { userId: "u1", email: "buyer@example.com" } as { userId: string; email: string } | null,
  sent: [] as any[],
  mailOk: true,
  createErr: null as any,
  verifyErr: null as any,
  created: [] as any[],
}));

vi.mock("@/lib/customer-auth", () => ({ currentCustomer: async () => h.customer }));
vi.mock("@/lib/mailer", () => ({ sendMail: async (m: any) => { h.sent.push(m); return { ok: h.mailOk }; } }));
vi.mock("@/lib/site-url", () => ({ siteUrl: () => "https://cultraven.test" }));
vi.mock("@/lib/cod-otp", async (orig) => {
  const real = await orig<typeof import("@/lib/cod-otp")>();
  return {
    ...real,
    createOtp: async (ctx: any, ip: string) => { if (h.createErr) throw h.createErr; h.created.push({ ctx, ip }); return { code: "482913", expiresAt: new Date(Date.now() + 300_000) }; },
    verifyOtp: async (ctx: any, code: string) => { if (h.verifyErr) throw h.verifyErr; return { token: `tok.${ctx.userId}.${code}` }; },
  };
});

import { POST as send } from "./send/route";
import { POST as verify } from "./verify/route";
import { OtpError } from "@/lib/cod-otp";

const call = (fn: (req: NextRequest) => Promise<Response>, body: unknown, headers: Record<string, string> = {}) =>
  fn(new NextRequest("http://localhost/api/cod/otp/x", { method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));

beforeEach(() => { h.customer = { userId: "u1", email: "buyer@example.com" }; h.sent = []; h.mailOk = true; h.createErr = null; h.verifyErr = null; h.created = []; });

describe("POST /api/cod/otp/send", () => {
  it("emails the code to the ACCOUNT's address and never returns the code", async () => {
    const r = await call(send, { phone: "9826741358", email: "attacker@evil.com" });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(JSON.stringify(body)).not.toContain("482913");
    expect(body.sent).toBe(true);
    expect(body.to).not.toContain("buyer@example.com"); // masked
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ to: "buyer@example.com", kind: "cod-otp" });
    expect(h.sent[0].text).toContain("482913");
    expect(h.sent[0].subject).toContain("482913");
    expect(h.created[0].ctx).toEqual({ userId: "u1", email: "buyer@example.com", phone: "9826741358" });
  });

  it("signed-out visitors, other websites and bad phones are refused", async () => {
    h.customer = null;
    expect((await call(send, { phone: "9826741358" })).status).toBe(401);
    h.customer = { userId: "u1", email: "buyer@example.com" };
    expect((await call(send, { phone: "9826741358" }, { origin: "https://evil.com", "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await call(send, { phone: "12345" })).status).toBe(422);
    expect(h.sent).toHaveLength(0);
  });

  it("asking too often is a 429 with a wait time, and nothing is emailed", async () => {
    h.createErr = new OtpError("TOO_SOON", "Please wait a few seconds before asking for another code.", 21);
    const r = await call(send, { phone: "9826741358" });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("21");
    expect(h.sent).toHaveLength(0);
  });

  it("if the email cannot be sent the customer is told, not left waiting", async () => {
    h.mailOk = false;
    expect((await call(send, { phone: "9826741358" })).status).toBe(503);
  });
});

describe("POST /api/cod/otp/verify", () => {
  it("a right code returns the order token", async () => {
    const r = await call(verify, { phone: "9826741358", code: "482913" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ verified: true, codToken: "tok.u1.482913" });
  });

  it("a wrong code is a 400 that says how many tries are left", async () => {
    h.verifyErr = new OtpError("WRONG", "That code isn't right.", 0, 3);
    const r = await call(verify, { phone: "9826741358", code: "111111" });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ code: "WRONG", triesLeft: 3 });
  });

  it("refuses signed-out users, other websites and codes that are not 6 digits", async () => {
    h.customer = null;
    expect((await call(verify, { phone: "9826741358", code: "482913" })).status).toBe(401);
    h.customer = { userId: "u1", email: "buyer@example.com" };
    expect((await call(verify, { phone: "9826741358", code: "482913" }, { origin: "https://evil.com", "sec-fetch-site": "cross-site" })).status).toBe(403);
    for (const code of ["12345", "abcdef", "", "1234567"]) expect((await call(verify, { phone: "9826741358", code })).status).toBe(422);
  });
});
