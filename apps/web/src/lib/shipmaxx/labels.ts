/**
 * GET /shipping/download-label?awb=... (from the docs): the print-ready PDF shipping label. It carries the customer's name, address and
 * phone, so it is ADMIN ONLY and never cached. The docs warn that some downloads can arrive as HTML with status 200, so the bytes are
 * checked to really be a PDF before anything is handed on.
 */
import { ShipmaxxError } from "./errors";
import { shipmaxx } from "./index";

export const isPdf = (buf: Buffer) => buf.length > 100 && buf.subarray(0, 5).toString("latin1") === "%PDF-";

export async function downloadLabel(awb: string, request: typeof shipmaxx.request = shipmaxx.request): Promise<Buffer> {
  // Only the exact characters an AWB can have go into the address (the AWB itself comes from OUR database, never from the browser).
  if (!/^[A-Za-z0-9\-_/]{4,60}$/.test(awb)) throw new ShipmaxxError("config", "Internal error: invalid shipping number");
  const r = await request<Buffer>({ path: "/shipping/download-label", query: { awb }, kind: "read", expect: "binary", timeoutMs: 30_000 });
  if (!Buffer.isBuffer(r.data) || !isPdf(r.data) || !/pdf/i.test(r.contentType)) {
    throw new ShipmaxxError("bad_response", "ShipMaxx did not send a PDF label (it may still be preparing it). Try again in a minute.", { status: r.status });
  }
  return r.data;
}
