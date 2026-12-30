/**
 * ShipMaxx connection check: READ-ONLY. It logs in once and asks four harmless questions. It creates, changes and charges nothing.
 *   Run from the apps/web folder:   node scripts/shipmaxx-check.mjs
 * Reads SHIPMAXX_BASE_URL, SHIPMAXX_EMAIL, SHIPMAXX_PASSWORD, SHIPMAXX_CHANNEL_ID, SHIPMAXX_PICKUP_ADDRESS_ID from apps/web/.env
 * (or from the environment). Prints only yes/no results and non-secret facts: never the password, the token, or customer data.
 * ShipMaxx allows 2 logins per 10 minutes per IP, so the script refuses to run again within 10 minutes of the last run.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, "..", ".env");
const env = { ...process.env };
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(SHIPMAXX_[A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
}

const ok = (b) => (b ? "OK   " : "FAIL ");
const keys0 = (o) => (o && typeof o === "object" ? Object.keys(o).sort().join(",") : "none");
const stamp = path.join(os.tmpdir(), "cultraven-shipmaxx-check.txt");
const last = fs.existsSync(stamp) ? Number(fs.readFileSync(stamp, "utf8")) : 0;
if (Date.now() - last < 10 * 60_000) {
  console.log(`Please wait: ShipMaxx allows only 2 logins per 10 minutes. Try again in ${Math.ceil((10 * 60_000 - (Date.now() - last)) / 60_000)} minute(s).`);
  process.exit(1);
}

const need = ["SHIPMAXX_BASE_URL", "SHIPMAXX_EMAIL", "SHIPMAXX_PASSWORD"].filter((k) => !env[k]);
if (need.length) { console.log("Missing in apps/web/.env:", need.join(", ")); process.exit(1); }
const base = env.SHIPMAXX_BASE_URL.replace(/\/+$/, "");
if (!/^https:\/\/appapi\.(shipmaxx360|losung360)\.com\/external\/v1$/.test(base)) { console.log("SHIPMAXX_BASE_URL must look like https://appapi.shipmaxx360.com/external/v1"); process.exit(1); }

async function call(method, p, { token, json } = {}) {
  const r = await fetch(base + p, { method, redirect: "error", signal: AbortSignal.timeout(20_000), headers: { Accept: "application/json", ...(json ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: json ? JSON.stringify(json) : undefined });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = null; }
  return { status: r.status, data };
}

fs.writeFileSync(stamp, String(Date.now()));
console.log(`Host: ${new URL(base).host}`);

const login = await call("POST", "/auth/login", { json: { email_id: env.SHIPMAXX_EMAIL, password: env.SHIPMAXX_PASSWORD } });
const token = login.data?.access_token;
console.log(`${ok(login.status === 200 && token)}login (HTTP ${login.status})${login.status === 401 ? "  -> wrong email or password, or the integration password is not set yet" : ""}${login.status === 403 ? "  -> account inactive" : ""}${login.status === 429 ? "  -> too many logins, wait 10 minutes" : ""}`);
if (!token) process.exit(1);

const wh = await call("GET", "/warehouses?status=1", { token });
const list = Array.isArray(wh.data) ? wh.data : [];
console.log(`${ok(wh.status === 200)}warehouses (HTTP ${wh.status}): ${list.map((w) => `id ${w.id} "${w.name}" ${w.city ?? ""} ${w.pincode ?? ""}`).join(" | ") || "none"}`);
if (env.SHIPMAXX_PICKUP_ADDRESS_ID) console.log(`${ok(list.some((w) => String(w.id) === env.SHIPMAXX_PICKUP_ADDRESS_ID))}SHIPMAXX_PICKUP_ADDRESS_ID ${env.SHIPMAXX_PICKUP_ADDRESS_ID} is one of your warehouses`);

// Which sales channel the website will use (a plain number, not a secret).
console.log(`${ok(env.SHIPMAXX_CHANNEL_ID === "4524")}SHIPMAXX_CHANNEL_ID is "${env.SHIPMAXX_CHANNEL_ID ?? "(not set)"}" (expected 4524, the connected "Cultraven" channel)`);

for (const payment of ["prepaid", "cod"]) {
  const q = await call("POST", "/shipping/serviceability", { token, json: { source_pincode: "452005", destination_pincode: "560001", weight_kg: 0.25, payment_type: payment, shipment_type: "forward", shipment_value: 899, filter_type: "all", sort_by: "recommended" } });
  const carriers = Array.isArray(q.data) ? q.data : [];
  if (payment === "prepaid") console.log(`     (each carrier has the fields: ${keys0(carriers[0])})`);
  console.log(`${ok(q.status === 200)}delivery check Indore to Bengaluru, ${payment} (HTTP ${q.status}): ${carriers.map((c) => `${c.courier_name} ${c.is_serviceable ? `Rs ${c.rate}, ${c.estimated_delivery_days ?? "?"} days (carrier_id ${c.carrier_id})` : "not serviceable"}`).join(" | ") || "no carriers"}`);
}

// Does ShipMaxx's own "cheapest" sort agree with picking the lowest rate ourselves?
await new Promise((r) => setTimeout(r, 700));
const ch = await call("POST", "/shipping/serviceability", { token, json: { source_pincode: "452005", destination_pincode: "560001", weight_kg: 0.25, payment_type: "prepaid", shipment_type: "forward", shipment_value: 899, filter_type: "all", sort_by: "cheapest" } });
const chList = (Array.isArray(ch.data) ? ch.data : []).filter((c) => c.is_serviceable && typeof c.rate === "number");
const lowest = chList.reduce((b, c) => (!b || c.rate < b.rate ? c : b), null);
console.log(`${ok(ch.status === 200 && !!lowest)}sort_by=cheapest (HTTP ${ch.status}): first listed ${chList[0]?.courier_name ?? "none"} Rs ${chList[0]?.rate ?? "?"}; lowest rate in list ${lowest?.courier_name ?? "none"} Rs ${lowest?.rate ?? "?"}${chList[0] && lowest && chList[0].rate === lowest.rate ? "  -> same" : "  -> DIFFERENT"}`);

const keys = (o) => (o && typeof o === "object" ? Object.keys(o).sort().join(",") : "none");
const orders = await call("GET", "/orders?limit=1", { token });
console.log(`${ok(orders.status === 200)}orders list (HTTP ${orders.status}): total ${orders.data?.meta?.total ?? "?"}`);

// More read-only checks: these show that the answers have the shape the website's code expects (only field NAMES are printed).
const ndr = await call("GET", "/ndr", { token });
console.log(`${ok(ndr.status === 200 && Array.isArray(ndr.data?.shipments))}failed deliveries list (HTTP ${ndr.status}): ${ndr.data?.shipments?.length ?? "?"} found; fields: ${keys(ndr.data?.shipments?.[0])}`);
const wd = await call("GET", "/weight-disputes?limit=1", { token });
console.log(`${ok(wd.status === 200 && Array.isArray(wd.data?.data))}weight disputes list (HTTP ${wd.status}): total ${wd.data?.meta?.total ?? "?"}; fields: ${keys(wd.data?.data?.[0])}`);
const rt = await call("GET", "/returns?limit=1", { token });
console.log(`${ok(rt.status === 200 && Array.isArray(rt.data?.data))}returns list (HTTP ${rt.status}): total ${rt.data?.meta?.total ?? "?"}; fields: ${keys(rt.data?.data?.[0])}`);
const sh = await call("GET", "/shipping/shipments?per_page=1", { token });
console.log(`${ok(sh.status === 200)}shipments list (HTTP ${sh.status}): total ${sh.data?.meta?.pagination?.total ?? "?"}`);
const rev = await call("POST", "/shipping/serviceability", { token, json: { source_pincode: "560001", destination_pincode: "452005", weight_kg: 0.25, payment_type: "prepaid", shipment_type: "reverse", shipment_value: 899, filter_type: "all", sort_by: "recommended" } });
const rc = Array.isArray(rev.data) ? rev.data : [];
console.log(`${ok(rev.status === 200)}return (reverse) delivery check Bengaluru to Indore (HTTP ${rev.status}): ${rc.length} carriers; first: ${rc.find((c) => c.is_serviceable)?.courier_name ?? "none"}`);
const first = (Array.isArray(await Promise.resolve([])) ? null : null);
void first;
console.log("\nNothing was created, changed or charged.");
