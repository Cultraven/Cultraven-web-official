/**
 * Coordinated release of the shipping / COD wording (owner decisions 2026-12-31).
 *
 *   pnpm --filter @shop/web db:release-copy             PREVIEW: shows every change, writes NOTHING
 *   pnpm --filter @shop/web db:release-copy -- --apply  writes, after saving a backup file first
 *   pnpm --filter @shop/web db:release-copy -- --restore=scripts/copy-backup-release-<time>.json   puts the saved originals back (rollback)
 *
 * WHY: the new checkout code charges free delivery from Rs 1,999 and COD up to Rs 3,000. The live CMS still says Rs 999 / Rs 5,000
 * / flat Rs 49 / COD Rs 29 / 4-6 days. Run this at the SAME release as the deploy (see SHIPMAXX_RELEASE_RUNBOOK.md at the repo root).
 *
 * SAFE BY DESIGN
 *  - Only these places are touched: the announcement bar line, the first trust badge, and the Shipping and Terms pages (delivery
 *    and COD wording). The Returns wording is NOT touched.
 *  - The new wording comes from src/lib/cms/legal-defaults.json (the same text the tests check), so there is one source of truth.
 *  - A field is replaced ONLY if it still contains the old figures (Rs 999, Rs 5,000, Rs 49, Rs 29, "4 to 6"). Anything you have
 *    already edited by hand in the Admin is left alone and reported as "left alone".
 *  - Sections are matched by their heading, not by position.
 *  - --apply first writes the original of every changed document to scripts/copy-backup-release-<time>.json (git-ignored).
 *  - Running it twice is harmless: the second time nothing matches any more.
 */
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";

const here = path.dirname(fileURLToPath(import.meta.url));
for (const file of [path.join(here, "../.env"), path.join(here, "../.env.local")]) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
  }
}
const APPLY = process.argv.includes("--apply");
const defaults = JSON.parse(fs.readFileSync(path.join(here, "../src/lib/cms/legal-defaults.json"), "utf8"));

/** A text still carries the OLD figures. */
const OLD = /₹\s?999\b|₹\s?5,?000\b|₹\s?49\b|₹\s?29\b|4 to 6|4–6|COD fee of|flat delivery fee/;
const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

const report = []; // { where, status: "change" | "left alone" | "not found", from?, to? }
const note = (where, status, from, to) => report.push({ where, status, from, to });
const clip = (v) => JSON.stringify(v).slice(0, 140);

/** Replace a single string field when it still has the old figures. Returns the value to keep. */
function sync(where, current, next) {
  if (current === next) return current;
  if (typeof current !== "string" || !OLD.test(current)) { note(where, "left alone", current); return current; }
  note(where, "change", current, next);
  return next;
}

function fixPolicyPage(key, data, wantedSections) {
  const want = defaults[key];
  const d = structuredClone(data);
  if (key === "page.shipping") {
    d.metaDescription = sync(`${key}.metaDescription`, d.metaDescription, want.metaDescription);
    (d.highlights ?? []).forEach((h, i) => {
      const w = want.highlights?.[i];
      if (!w) return;
      if (i === 1 && h.title === "Standard delivery" && OLD.test(h.subtitle ?? "")) { note(`${key}.highlights[${i}].title`, "change", h.title, w.title); h.title = w.title; }
      h.subtitle = sync(`${key}.highlights[${i}].subtitle`, h.subtitle, w.subtitle);
    });
  }
  for (const heading of wantedSections) {
    const w = want.sections.find((s) => norm(s.heading) === norm(heading));
    const live = (d.sections ?? []).find((s) => norm(s.heading) === norm(heading));
    if (!w) { note(`${key} "${heading}"`, "not found", "(not in the new defaults)"); continue; }
    if (!live) { note(`${key} "${heading}"`, "not found", "(no such section live)"); continue; }
    live.body = sync(`${key} section "${heading}"`, live.body, w.body);
  }
  return d;
}

const PLAN = [
  { key: "site.announcement", fix: (d) => {
    const o = structuredClone(d);
    (o.items ?? []).forEach((it, i) => { if (it?.text === "FREE SHIPPING ABOVE ₹999") { note(`site.announcement items[${i}].text`, "change", it.text, "FREE SHIPPING ABOVE ₹1,999"); it.text = "FREE SHIPPING ABOVE ₹1,999"; } });
    return o;
  } },
  { key: "site.trustBadges", fix: (d) => {
    const o = structuredClone(d);
    (o.items ?? []).forEach((it, i) => { if (it?.title === "Free Delivery ₹999+") { note(`site.trustBadges items[${i}].title`, "change", it.title, "Free Delivery ₹1,999+"); it.title = "Free Delivery ₹1,999+"; } });
    return o;
  } },
  { key: "page.shipping", fix: (d) => fixPolicyPage("page.shipping", d, ["Delivery charges", "Delivery time", "Cash on Delivery"]) },
  { key: "page.terms", fix: (d) => fixPolicyPage("page.terms", d, ["Payments", "Delivery"]) },
];

if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set (apps/web/.env)");
const uri = process.env.MONGODB_URI.trim().replace(/^MONGODB_URI\s*=\s*/i, "").replace(/^["']+|["']+$/g, "");
try {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
} catch (e) {
  if (!/querySrv/.test(String(e.message))) throw e;
  dns.setServers((process.env.MONGODB_DNS_SERVERS || "8.8.8.8,1.1.1.1").split(",").map((s) => s.trim()));
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
}
const col = mongoose.connection.db.collection("cmssections");

// Rollback: put the originals from a backup file back (only the "data" of the sections that release-copy changed).
const restoreArg = process.argv.find((a) => a.startsWith("--restore="));
if (restoreArg) {
  const file = path.resolve(restoreArg.slice("--restore=".length));
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const b of saved) {
    const r = await col.updateOne({ _id: new mongoose.Types.ObjectId(String(b._id)) }, { $set: { data: b.original.data, updatedAt: new Date() } });
    console.log(`restored ${b.key}: ${r.matchedCount ? "ok" : "section not found"}`);
  }
  await mongoose.disconnect();
  process.exit(0);
}

const backups = [];
const writes = [];
for (const step of PLAN) {
  const doc = await col.findOne({ key: step.key });
  if (!doc) { note(step.key, "not found", "(section not in the database: the website uses its built-in text for it)"); continue; }
  const before = report.filter((r) => r.status === "change").length;
  const nextData = step.fix(doc.data ?? {});
  if (report.filter((r) => r.status === "change").length > before) {
    backups.push({ collection: "cmssections", _id: doc._id, key: doc.key, original: { data: doc.data } });
    writes.push({ _id: doc._id, data: nextData });
  }
}

for (const r of report) {
  if (r.status === "change") console.log(`CHANGE      ${r.where}\n    - ${clip(r.from)}\n    + ${clip(r.to)}`);
  else console.log(`${r.status.toUpperCase().padEnd(11)} ${r.where}  ${r.status === "left alone" ? "(edited by hand or already new): " : ""}${clip(r.from ?? "")}`);
}
const changes = report.filter((r) => r.status === "change").length;
console.log(`\n${changes} change(s) in ${writes.length} section(s).`);
if (!APPLY) {
  console.log("Preview only - nothing was written. Re-run with --apply (a backup file is written first).");
} else if (writes.length) {
  const file = path.join(here, `copy-backup-release-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify(backups, null, 2));
  console.log(`Backup of the originals: ${file}`);
  for (const w of writes) await col.updateOne({ _id: w._id }, { $set: { data: w.data, updatedAt: new Date() } });
  console.log("Applied.");
} else {
  console.log("Nothing to apply.");
}
await mongoose.disconnect();
