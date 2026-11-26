// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";

const accounts: any[] = [];
const queries: any[] = [];
vi.mock("@/lib/db", () => ({ connectToDatabase: vi.fn(async () => {}) }));
vi.mock("@/lib/models/User", () => ({
  User: {
    findOne: (q: any) => {
      queries.push(q);
      const hit = accounts.find((a) => a.email === q.email && a.status === q.status && q.role.$in.includes(a.role));
      return { select: () => ({ lean: async () => hit ?? null }) };
    },
  },
}));

import { NextRequest } from "next/server";
import { POST } from "./route";
import { getAdminRole, isSuperAdminRequest } from "@/lib/admin-auth";

const PASSWORD = "a-test-password";
let n = 0;
const signIn = (email: string, password = PASSWORD) =>
  POST(new NextRequest("http://localhost/api/auth/admin-login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost", "x-forwarded-for": `10.0.0.${++n}` },
    body: JSON.stringify({ email, password }),
  }));
const sessionOf = (res: Response) => new Request("http://localhost/x", { headers: { cookie: (res.headers.get("set-cookie") || "").split(";")[0] } });

beforeEach(async () => {
  process.env.SESSION_SECRET = "test-secret";
  delete process.env.ADMIN_EMAIL;
  delete process.env.ADMIN_PASSWORD;
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  accounts.length = 0;
  queries.length = 0;
  for (const [email, role, status] of [["boss@x.in", "superadmin", "active"], ["staff@x.in", "admin", "active"], ["shopper@x.in", "customer", "active"], ["rider@x.in", "delivery", "active"], ["gone@x.in", "superadmin", "deleted"]]) {
    accounts.push({ _id: { toString: () => `id-${email}` }, email, role, status, passwordHash });
  }
});

describe("admin sign-in with saved accounts", () => {
  it("a stored super admin gets a super admin session", async () => {
    const res = await signIn("Boss@x.in");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, role: "superadmin" });
    expect(isSuperAdminRequest(sessionOf(res))).toBe(true);
  });

  it("a stored admin stays an ordinary admin", async () => {
    const res = await signIn("staff@x.in");
    expect(getAdminRole(sessionOf(res))).toBe("admin");
    expect(isSuperAdminRequest(sessionOf(res))).toBe(false);
  });

  it("customers, delivery partners, closed accounts and wrong passwords are refused", async () => {
    for (const res of [await signIn("shopper@x.in"), await signIn("rider@x.in"), await signIn("gone@x.in"), await signIn("boss@x.in", "wrong-password")]) {
      expect(res.status).toBe(401);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });
});
