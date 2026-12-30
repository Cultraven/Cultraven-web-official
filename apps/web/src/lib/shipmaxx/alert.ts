/**
 * Emails the admins when ShipMaxx needs a human (login rejected, login limit hit, ...). At most one email per kind per hour,
 * decided in the database so several server instances don't each send one. Never throws. The text has no secrets.
 */
import { getSmtpSettings, sendMail } from "@/lib/mailer";
import type { StateStore } from "./state-store";

const GAP_MS = 60 * 60_000;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

export function createAdminAlert(store: () => StateStore) {
  return async function alertAdmins(kind: string, text: string): Promise<void> {
    try {
      if (!(await store().throttleAlert(kind, Date.now(), GAP_MS))) return;
      const settings = await getSmtpSettings();
      const subject = `[CULTRAVEN] ShipMaxx needs attention: ${kind}`;
      const body = `${text}\n\nShipping calls are paused or failed safely. Check the ShipMaxx settings on the server, then try again.`;
      for (const to of settings?.adminEmails ?? []) {
        await sendMail({ to, subject, text: body, html: `<p>${esc(text)}</p><p>Shipping calls are paused or failed safely. Check the ShipMaxx settings on the server, then try again.</p>`, kind: "admin-shipmaxx-alert" });
      }
    } catch (e) {
      console.error("[shipmaxx] alert failed:", e instanceof Error ? e.message : e);
    }
  };
}
