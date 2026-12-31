// @vitest-environment node
/** Step 7b: failed deliveries (NDR) and weight disputes, especially the irreversible "accept". */
import { describe, it, expect, vi } from "vitest";
import { acceptDispute, disputeHistory, listDisputes, listNdr, ndrAction, type DisputeRow } from "./ndr";
import { ShipmaxxError } from "./errors";

const answer = (data: unknown) => vi.fn(async (_r?: unknown) => ({ status: 200, data, contentType: "application/json" }));

describe("listNdr", () => {
  it("reads the documented shape as plain text and asks with the status filter", async () => {
    const req = answer({ status: true, shipments: [{ id: 12, awb: "1234567890", order_id: 1042, reason: "<b>Customer</b> not available", attempt_number: 1, status: "pending", created_at: "2026-06-10T09:00:00" }, { id: "x'; drop", awb: "9" }] });
    const rows = await listNdr("pending", req as any);
    expect(rows).toEqual([{ id: "12", awb: "1234567890", orderId: 1042, reason: "Customer not available", attempt: 1, status: "pending", createdAt: "2026-06-10T09:00:00" }]); // a strange id is dropped
    expect(req).toHaveBeenCalledWith({ path: "/ndr", query: { status: "pending" }, kind: "read" });
  });
  it("an unknown status filter is ignored; a strange answer is an error", async () => {
    const req = answer({ status: true, shipments: [] });
    await listNdr("<script>", req as any);
    expect(req).toHaveBeenCalledWith({ path: "/ndr", kind: "read" });
    await expect(listNdr(undefined, answer({ nope: 1 }) as any)).rejects.toBeInstanceOf(ShipmaxxError);
  });
});

describe("ndrAction", () => {
  it("sends only the documented fields, as a write", async () => {
    const req = answer({ status: "success", message: "Action recorded successfully", metadata: {} });
    expect(await ndrAction("12", "reattempt", "  Customer confirmed tomorrow ", req as any)).toEqual({ message: "Action recorded successfully" });
    expect(req).toHaveBeenCalledWith({ method: "POST", path: "/ndr/12/action", kind: "write", json: { action: "reattempt", notes: "Customer confirmed tomorrow" } });
  });
  it("leaves out empty notes", async () => {
    const req = answer({ status: "success" });
    await ndrAction("12", "escalate", "", req as any);
    expect((req.mock.calls[0][0] as any).json).toEqual({ action: "escalate" });
  });
  it("refuses a strange id or action before calling", async () => {
    const req = vi.fn();
    await expect(ndrAction("12/../x", "reattempt", "", req as any)).rejects.toBeInstanceOf(ShipmaxxError);
    await expect(ndrAction("12", "delete" as any, "", req as any)).rejects.toBeInstanceOf(ShipmaxxError);
    expect(req).not.toHaveBeenCalled();
  });
});

const raw = (over: Record<string, unknown> = {}) => ({ id: 1, awb: "1234567890", order_id: 1042, order_number: "#1001", courier_name: "Delhivery", declared_weight: 0.5, courier_weight: 1.2, extra_charge: 45, status: 1, status_label: "New", created_at: "2026-06-20T10:00:00", ...over });
const row = (over: Partial<DisputeRow> = {}): DisputeRow => ({ id: 1, awb: "1234567890", orderId: 1042, orderNumber: "#1001", courier: "Delhivery", declaredKg: 0.5, courierKg: 1.2, extraCharge: 45, status: 1, statusLabel: "New", createdAt: null, ...over });

describe("weight disputes: reading", () => {
  it("list: documented shape, status filter, capped page size", async () => {
    const req = answer({ status: "success", data: [raw()], meta: { total: 1 } });
    expect(await listDisputes({ status: 1, limit: 500, offset: -4 }, req as any)).toEqual([row({ createdAt: "2026-06-20T10:00:00" })]);
    expect(req).toHaveBeenCalledWith({ path: "/weight-disputes", kind: "read", query: { status: 1, limit: 50, offset: 0 } });
  });
  it("history: plain text only", async () => {
    const req = answer({ status: "success", data: [{ event: "Dispute Created", description: "Courier charged <b>1.2</b> kg", actor: "system", created_at: "2026-06-20T10:00:00" }] });
    expect(await disputeHistory(1, req as any)).toEqual([{ event: "Dispute Created", description: "Courier charged 1.2 kg", actor: "system", at: "2026-06-20T10:00:00" }]);
  });
  it("odd input is refused", async () => {
    await expect(disputeHistory(-1, vi.fn() as any)).rejects.toBeInstanceOf(ShipmaxxError);
    await expect(listDisputes({}, answer({ nope: 1 }) as any)).rejects.toBeInstanceOf(ShipmaxxError);
  });
});

describe("accepting a dispute (charges the wallet, cannot be undone)", () => {
  const ok = () => vi.fn(async (_r?: unknown) => ({ status: 200, data: { status: "success", message: "Dispute accepted and charge successfully deducted from wallet." }, contentType: "application/json" }));

  it("accepts only after re-reading the dispute from ShipMaxx: still 'New' and exactly the amount the admin saw", async () => {
    const request = ok(); const record = vi.fn(async () => undefined);
    const r = await acceptDispute(1, 45, { list: (async () => [row()]) as any, request: request as any, record });
    expect(r).toEqual({ result: "accepted", message: "Accepted. ₹45 was charged to your ShipMaxx wallet." });
    expect(request).toHaveBeenCalledWith({ method: "POST", path: "/weight-disputes/1/accept", kind: "write" });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), expect.stringContaining("₹45"));
  });
  it("the amount changed since the admin looked: refused, nothing charged", async () => {
    const request = ok();
    const r = await acceptDispute(1, 45, { list: (async () => [row({ extraCharge: 450 })]) as any, request: request as any });
    expect(r).toMatchObject({ result: "blocked" });
    expect((r as any).reason).toContain("450");
    expect(request).not.toHaveBeenCalled();
  });
  it("no longer 'New' (not in the waiting list): refused", async () => {
    const request = ok();
    expect(await acceptDispute(1, 45, { list: (async () => []) as any, request: request as any })).toMatchObject({ result: "blocked" });
    expect(request).not.toHaveBeenCalled();
  });
  it("cannot read ShipMaxx: nothing charged", async () => {
    const request = ok();
    expect(await acceptDispute(1, 45, { list: (async () => { throw new ShipmaxxError("timeout", "slow"); }) as any, request: request as any })).toMatchObject({ result: "blocked" });
    expect(request).not.toHaveBeenCalled();
  });
  it("TIMEOUT: never retried; the admin is told to check (it may have been charged)", async () => {
    const request = vi.fn(async () => { throw new ShipmaxxError("timeout", "slow", { outcomeUnknown: true }); });
    const r = await acceptDispute(1, 45, { list: (async () => [row()]) as any, request: request as any });
    expect(r).toMatchObject({ result: "review" });
    expect((r as any).reason).toContain("may have been accepted and charged");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("an unclear answer counts as unknown, not as success", async () => {
    const request = vi.fn(async () => ({ status: 200, data: { message: "hm" }, contentType: "application/json" }));
    expect(await acceptDispute(1, 45, { list: (async () => [row()]) as any, request: request as any })).toMatchObject({ result: "review" });
  });
  it("a refusal (e.g. already accepted) is shown, nothing charged", async () => {
    const request = vi.fn(async () => { throw new ShipmaxxError("business", "x", { status: 400, detail: "Only new disputes can be accepted" }); });
    const r = await acceptDispute(1, 45, { list: (async () => [row()]) as any, request: request as any });
    expect(r).toMatchObject({ result: "failed" });
    expect((r as any).reason).toContain("Only new disputes");
  });
  it("two clicks at once: one acceptance", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const request = vi.fn(async () => { await gate; return { status: 200, data: { status: "success" }, contentType: "application/json" }; });
    const deps = { list: (async () => [row()]) as any, request: request as any };
    const a = acceptDispute(1, 45, deps);
    await new Promise((r) => setTimeout(r, 5));
    const b = await acceptDispute(1, 45, deps);
    expect(b).toMatchObject({ result: "blocked" });
    release();
    expect((await a).result).toBe("accepted");
    expect(request).toHaveBeenCalledTimes(1);
  });
});
