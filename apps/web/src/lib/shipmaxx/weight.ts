/**
 * ONE weight rule for the whole shop: checkout price, the order we send to ShipMaxx, the check before shipping.
 *
 * ShipMaxx's own rule (API document, weight disputes): chargeable weight = max(dead weight, length x breadth x height / 5000),
 * all in kg / cm. A light but bulky parcel is billed by its volume. Confirmed on the first live order: box 40.64 x 33.02 x 4 cm
 * -> volumetric 1.0735 kg (ShipMaxx shows 1.074), and the cheapest courier price for 1.074 kg matches what the ShipMaxx app listed.
 *
 * The dead weight (250 g per packed piece, the client's figure) and the box size (SHIPMAXX_PACKAGE_*) are inputs only: this file never
 * changes them. It just applies ShipMaxx's rule to them, so the customer is quoted for the weight the courier will really bill.
 */
import { ITEM_WEIGHT_KG } from "@/lib/shipping";

/** ShipMaxx / couriers: volume in cm3 divided by 5000 gives kg. */
export const VOLUMETRIC_DIVISOR = 5000;

export interface BoxSize { lengthCm: number; widthCm: number; heightCmPerPiece: number }

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const wholePieces = (pieces: number) => Math.max(1, Math.floor(pieces) || 1);

/** The parcel height we send: the per-piece height times the pieces (same rounding as the order payload). */
export const parcelHeightCm = (pieces: number, box: BoxSize) => Math.round(Math.max(1, box.heightCmPerPiece * wholePieces(pieces)) * 100) / 100;

/** Real weight of the packed parcel (paper bag included): 250 g per piece. */
export const deadWeightKg = (pieces: number) => round3(wholePieces(pieces) * ITEM_WEIGHT_KG);

/** Weight by volume, from the box size we send. */
export const volumetricWeightKg = (pieces: number, box: BoxSize) => round3((box.lengthCm * box.widthCm * parcelHeightCm(pieces, box)) / VOLUMETRIC_DIVISOR);

/** What the courier bills. Without a configured box size only the real weight is known. */
export const billableWeightKg = (pieces: number, box: BoxSize | null | undefined) => (box ? Math.max(deadWeightKg(pieces), volumetricWeightKg(pieces, box)) : deadWeightKg(pieces));

/** The box size from the server settings, or null when it is not (fully) set. Never throws and never guesses. */
export function readBoxSize(env: NodeJS.ProcessEnv = process.env): BoxSize | null {
  const read = (name: string) => { const n = Number(String(env[name] ?? "").trim()); return Number.isFinite(n) && n > 0 && n <= 200 ? n : null; };
  const lengthCm = read("SHIPMAXX_PACKAGE_LENGTH_CM"), widthCm = read("SHIPMAXX_PACKAGE_WIDTH_CM"), heightCmPerPiece = read("SHIPMAXX_PACKAGE_HEIGHT_CM_PER_PIECE");
  return lengthCm && widthCm && heightCmPerPiece ? { lengthCm, widthCm, heightCmPerPiece } : null;
}
