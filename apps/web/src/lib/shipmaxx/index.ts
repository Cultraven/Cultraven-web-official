/**
 * ShipMaxx integration (server only). Import from here:
 *   import { shipmaxx, ShipmaxxError } from "@/lib/shipmaxx";
 *   const r = await shipmaxx.request({ path: "/warehouses", query: { status: 1 } });
 *
 * Step 1 gives the safe client only. Order, shipment, label, tracking and return calls are built on top of it in the next steps.
 */
import { createAdminAlert } from "./alert";
import { createShipmaxxClient, type ShipmaxxClient } from "./client";
import { createMongoStore, type StateStore } from "./state-store";

export { ShipmaxxError, maskPii, type ShipmaxxErrorKind } from "./errors";
export { isShipmaxxConfigured, getChannelId, getPickupAddressId } from "./config";
export { LIMITS, SHIPMAXX_LIMITS } from "./limits";
export type { ShipmaxxRequest, ShipmaxxResponse } from "./client";

let instance: ShipmaxxClient | undefined;
let sharedStore: StateStore | undefined;

/** The one shared client of this server instance (the state it shares with other instances is in the database). */
export function getShipmaxx(): ShipmaxxClient {
  if (!instance) {
    sharedStore = createMongoStore();
    instance = createShipmaxxClient({ store: sharedStore, alert: createAdminAlert(() => sharedStore!) });
  }
  return instance;
}

/** Emails the admins (at most once an hour per kind). Never throws. */
export function alertAdmins(kind: string, text: string): Promise<void> {
  getShipmaxx();
  return createAdminAlert(() => sharedStore!)(kind, text);
}

export const shipmaxx = {
  request: <T = unknown>(req: Parameters<ShipmaxxClient["request"]>[0]) => getShipmaxx().request<T>(req),
};
