/**
 * POST /shipping/create-shipment (from the docs): assigns the AWB (the shipping number and label). THIS SPENDS WALLET MONEY.
 * Only the ShipMaxx order_id is sent; the carrier is auto-selected by ShipMaxx's rate engine. Never retried by this code.
 */
import { z } from "zod";
import { ShipmaxxError } from "./errors";
import { shipmaxx } from "./index";

const Answer = z.object({
  success: z.boolean(),
  awb: z.union([z.string(), z.number()]).nullable().optional(),
  courier_name: z.string().nullable().optional(),
  label_url: z.string().nullable().optional(),
});

export interface CreatedShipment { awb: string; courier: string; labelUrl: string | null }

const cleanUrl = (u: string | null | undefined) => (u && /^https:\/\/[^\s]{4,480}$/i.test(u) ? u : null);

/** Mark an AWB as created ONLY when the answer says success:true AND carries an awb (rules, section 7). Anything else = outcome unknown. */
export function parseCreateShipment(data: unknown, status = 200): CreatedShipment {
  const p = Answer.safeParse(data);
  const awb = p.success && p.data.awb !== null && p.data.awb !== undefined ? String(p.data.awb).trim() : "";
  if (!p.success || p.data.success !== true || !/^[A-Za-z0-9\-_/]{4,60}$/.test(awb)) {
    throw new ShipmaxxError("bad_response", "ShipMaxx's answer did not clearly say that the shipping number was created.", { status, outcomeUnknown: true });
  }
  return { awb, courier: (p.data.courier_name ?? "").trim().slice(0, 80), labelUrl: cleanUrl(p.data.label_url) };
}

export async function createShipment(shipmaxxOrderId: number, request: typeof shipmaxx.request = shipmaxx.request): Promise<CreatedShipment> {
  const r = await request({ method: "POST", path: "/shipping/create-shipment", kind: "write", json: { order_id: String(shipmaxxOrderId) } });
  return parseCreateShipment(r.data, r.status);
}
