// @vitest-environment node
/** Label download: admin only, the shipping number comes from OUR database, never cached, real PDF only. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { ShipmaxxError } from "@/lib/shipmaxx/errors";

const h = vi.hoisted(() => ({ admin: true, configured: true, order: null as any, downloads: [] as string[], fail: null as any }));
vi.mock("@/lib/admin-auth", () => ({ isAdminRequest: () => h.admin, getAdminUserId: () => "admin1" }));
vi.mock("@/lib/db", () => ({ connectToDatabase: async () => {} }));
vi.mock("@/lib/models/Order", () => ({ Order: { findById: () => ({ select: () => ({ lean: async () => h.order }) }) } }));
vi.mock("@/lib/shipmaxx/config", () => ({ isShipmaxxConfigured: () => h.configured }));
vi.mock("@/lib/shipmaxx/labels", () => ({ downloadLabel: async (awb: string) => { h.downloads.push(awb); if (h.fail) throw h.fail; return Buffer.from("%PDF-1.4 fake label"); } }));
import { GET } from "./route";
import { _clearRateLimits } from "@/lib/sanitize";

const ID = "64b7f0f0f0f0f0f0f0f0f0d1";
const get = (id = ID, url = `http://localhost/api/admin/orders/${ID}/label`) => GET(new NextRequest(url), { params: Promise.resolve({ id }) });
beforeEach(() => { _clearRateLimits(); h.admin = true; h.configured = true; h.downloads = []; h.fail = null; h.order = { shipmaxx: { awb: "AWB1234567", awbState: "created" } }; });

describe("GET /api/admin/orders/:id/label", () => {
  it("customers and visitors get nothing", async () => { h.admin = false; expect((await get()).status).toBe(401); expect(h.downloads).toHaveLength(0); });
  it("an admin gets the PDF, private and never cached, as a download", async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/pdf");
    expect(r.headers.get("cache-control")).toContain("no-store");
    expect(r.headers.get("cache-control")).toContain("private");
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="label-AWB1234567.pdf"');
    expect(Buffer.from(await r.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
  });
  it("the shipping number is the one saved on THIS order, whatever the request says", async () => {
    await get(ID, `http://localhost/api/admin/orders/${ID}/label?awb=SOMEONEELSES1`);
    expect(h.downloads).toEqual(["AWB1234567"]);
  });
  it("no active number (none, or cancelled) = 404, ShipMaxx is not asked", async () => {
    h.order = { shipmaxx: {} };
    expect((await get()).status).toBe(404);
    h.order = { shipmaxx: { awb: "AWB1234567", awbState: "cancelled" } };
    expect((await get()).status).toBe(404);
    h.order = null;
    expect((await get()).status).toBe(404);
    expect(h.downloads).toHaveLength(0);
  });
  it("bad id = 404; ShipMaxx not set up = 503", async () => {
    expect((await get("nope")).status).toBe(404);
    h.configured = false;
    expect((await get()).status).toBe(503);
  });
  it("ShipMaxx trouble is a clear 502 without technical detail; a non-PDF is explained", async () => {
    h.fail = new ShipmaxxError("timeout", "slow");
    const a = await get();
    expect(a.status).toBe(502);
    expect((await a.json()).error).toMatch(/try again/i);
    h.fail = new ShipmaxxError("bad_response", "ShipMaxx did not send a PDF label (it may still be preparing it). Try again in a minute.");
    expect((await (await get()).json()).error).toContain("did not send a PDF");
  });
});
