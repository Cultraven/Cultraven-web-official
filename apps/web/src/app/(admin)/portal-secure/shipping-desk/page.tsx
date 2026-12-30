"use client";
/**
 * Admin · Shipping desk: failed deliveries (NDR) and weight disputes from ShipMaxx.
 * Everything here is read live from ShipMaxx. Actions are recorded with your admin id. Two actions cannot be undone and ask twice:
 * "Return to us" for a failed delivery, and accepting a weight dispute (it charges the wallet).
 */
import React, { useState } from "react";
import { Alert, Badge, Button, Card, EmptyState, Field, PageHeader, TableSkeleton, useApi, useConfirm, useToast } from "@/components/admin/ui";

type Ndr = { id: string; awb: string; orderId: number | null; reason: string; attempt: number | null; status: string; createdAt: string | null; ourOrderId: string | null; ourOrderNumber: string | null };
type Dispute = { id: number; awb: string; orderId: number | null; orderNumber: string; courier: string; declaredKg: number | null; courierKg: number | null; extraCharge: number | null; status: number; statusLabel: string; createdAt: string | null };
type Hist = { event: string; description: string; actor: string; at: string | null };
const when = (iso: string | null) => { const d = iso ? new Date(iso) : null; return d && !Number.isNaN(d.getTime()) ? d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : ""; };

async function post(url: string, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && !j.held) throw new Error(j.error || `Something went wrong (${r.status})`);
  return j as { ok?: boolean; held?: boolean; message?: string; error?: string };
}

function NdrTab() {
  const [status, setStatus] = useState("pending");
  const { data, error, loading, reload } = useApi<{ rows: Ndr[] }>(`/api/admin/ndr?status=${status}`);
  const { toast } = useToast();
  const confirm = useConfirm();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  async function act(n: Ndr, action: "reattempt" | "escalate" | "follow_up" | "rto") {
    if (action === "rto") {
      const ok = await confirm({ title: "Send this parcel back to us?", message: "The courier will return the parcel to your warehouse. This cannot be undone. The customer will not receive this order.", confirmLabel: "Return to us", danger: true });
      if (!ok) return;
    }
    setBusy(`${n.id}:${action}`);
    try {
      const j = await post(`/api/admin/ndr/${n.id}/action`, { action, notes: notes[n.id] ?? "", awb: n.awb || undefined, confirmRto: action === "rto" ? true : undefined });
      if (j.held) toast(j.error || "Held: reload and check before trying again.", "error"); else toast(j.message || "Done");
    } catch (e) { toast(e instanceof Error ? e.message : "Could not do that", "error"); }
    finally { setBusy(null); reload(); }
  }

  return (
    <Card title="Failed deliveries" actions={<select className="adm-input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status"><option value="pending">Waiting for you</option><option value="action_requested">Action sent</option><option value="closed">Closed</option></select>}>
      {error ? <Alert>{error}</Alert> : null}
      {loading ? <TableSkeleton rows={4} cols={4} /> : (data?.rows ?? []).length === 0 ? <EmptyState title="Nothing here" description="No failed deliveries with this status." /> : (
        <div style={{ display: "grid", gap: 14 }}>
          {data!.rows.map((n) => (
            <div key={n.id} style={{ border: "1px solid var(--adm-line, #ddd)", padding: 12, borderRadius: 8 }}>
              <p style={{ margin: "0 0 4px" }}><b>{n.ourOrderNumber ?? `ShipMaxx order ${n.orderId ?? "?"}`}</b> · {n.awb} · attempt {n.attempt ?? "?"} <Badge tone={n.status === "closed" ? "success" : "warn"}>{n.status.replace(/_/g, " ") || "?"}</Badge></p>
              <p className="adm-hint" style={{ margin: "0 0 8px" }}>{n.reason || "No reason given"} · {when(n.createdAt)}{n.ourOrderId ? <> · <a href={`/portal-secure/orders/${n.ourOrderId}`}>Open the order</a></> : null}</p>
              {n.status !== "closed" ? (
                <>
                  <Field label="Note for the courier (optional)"><input className="adm-input" maxLength={300} value={notes[n.id] ?? ""} onChange={(e) => setNotes((m) => ({ ...m, [n.id]: e.target.value }))} placeholder="e.g. Customer confirmed available tomorrow" /></Field>
                  <div className="adm-actions" style={{ marginTop: 8 }}>
                    <Button loading={busy === `${n.id}:reattempt`} onClick={() => act(n, "reattempt")}>Try delivery again</Button>
                    <Button loading={busy === `${n.id}:follow_up`} onClick={() => act(n, "follow_up")}>Follow up</Button>
                    <Button loading={busy === `${n.id}:escalate`} onClick={() => act(n, "escalate")}>Escalate</Button>
                    <Button variant="danger" loading={busy === `${n.id}:rto`} onClick={() => act(n, "rto")}>Return to us…</Button>
                  </div>
                </>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function DisputesTab() {
  const [status, setStatus] = useState("1");
  const { data, error, loading, reload } = useApi<{ rows: Dispute[] }>(`/api/admin/weight-disputes?status=${status}`);
  const { toast } = useToast();
  const [openId, setOpenId] = useState<number | null>(null);
  const [hist, setHist] = useState<Hist[] | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);

  async function show(d: Dispute) {
    if (openId === d.id) { setOpenId(null); return; }
    setOpenId(d.id); setHist(null); setTyped("");
    try { const r = await fetch(`/api/admin/weight-disputes/${d.id}`); const j = await r.json(); setHist(r.ok ? j.history : []); } catch { setHist([]); }
  }
  async function accept(d: Dispute) {
    setBusy(true);
    try {
      const j = await post(`/api/admin/weight-disputes/${d.id}/accept`, { confirmText: "ACCEPT", seenExtraCharge: d.extraCharge ?? 0 });
      if (j.held) toast(j.error || "Held: check the dispute before trying again.", "error"); else toast(j.message || "Accepted");
      setOpenId(null);
    } catch (e) { toast(e instanceof Error ? e.message : "Could not accept", "error"); }
    finally { setBusy(false); reload(); }
  }

  return (
    <Card title="Weight disputes" actions={<select className="adm-input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status"><option value="1">New</option><option value="3">You disputed</option><option value="2">Accepted</option><option value="4">Expired</option><option value="5">Admin accepted</option><option value="6">Admin rejected</option></select>}>
      <p className="adm-hint" style={{ margin: "0 0 10px" }}>A courier says the parcel weighed more than declared and wants more money. Accepting charges your ShipMaxx wallet and cannot be undone. (Challenging a charge with proof photos is not built yet: do it in ShipMaxx.)</p>
      {error ? <Alert>{error}</Alert> : null}
      {loading ? <TableSkeleton rows={4} cols={4} /> : (data?.rows ?? []).length === 0 ? <EmptyState title="Nothing here" description="No disputes with this status." /> : (
        <div style={{ display: "grid", gap: 12 }}>
          {data!.rows.map((d) => (
            <div key={d.id} style={{ border: "1px solid var(--adm-line, #ddd)", padding: 12, borderRadius: 8 }}>
              <p style={{ margin: "0 0 4px" }}><b>{d.orderNumber || `Order ${d.orderId ?? "?"}`}</b> · {d.awb} · {d.courier} <Badge tone={d.status === 1 ? "warn" : "neutral"}>{d.statusLabel || d.status}</Badge></p>
              <p style={{ margin: "0 0 8px" }}>Declared {d.declaredKg ?? "?"} kg, courier says {d.courierKg ?? "?"} kg. Extra charge: <b>₹{d.extraCharge ?? "?"}</b> · {when(d.createdAt)}</p>
              <div className="adm-actions"><Button onClick={() => show(d)}>{openId === d.id ? "Close" : "See the timeline"}</Button></div>
              {openId === d.id ? (
                <div style={{ marginTop: 10 }}>
                  {hist === null ? <p className="adm-hint">Loading…</p> : hist.length === 0 ? <p className="adm-hint">No timeline.</p> : <ul style={{ margin: "0 0 10px", paddingLeft: 18 }}>{hist.map((h, i) => <li key={i}><b>{h.event}</b>{h.description ? ` · ${h.description}` : ""} <span className="adm-hint">{h.actor} {when(h.at)}</span></li>)}</ul>}
                  {d.status === 1 && d.extraCharge !== null ? (
                    <div>
                      <Alert>Accepting charges ₹{d.extraCharge} to your wallet. This cannot be reversed.</Alert>
                      <Field label="To accept, type ACCEPT"><input className="adm-input" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="ACCEPT" /></Field>
                      <div className="adm-actions" style={{ marginTop: 8 }}><Button variant="danger" loading={busy} disabled={typed !== "ACCEPT"} onClick={() => accept(d)}>Accept and pay ₹{d.extraCharge}</Button></div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export default function ShippingDeskPage() {
  const [tab, setTab] = useState<"ndr" | "disputes">("ndr");
  return (
    <>
      <PageHeader eyebrow="ShipMaxx" title="Shipping desk" description="Parcels the courier could not deliver, and courier weight charges waiting for a decision." />
      <div className="adm-actions" style={{ marginBottom: 12 }}>
        <Button variant={tab === "ndr" ? "primary" : "default"} onClick={() => setTab("ndr")}>Failed deliveries</Button>
        <Button variant={tab === "disputes" ? "primary" : "default"} onClick={() => setTab("disputes")}>Weight disputes</Button>
      </div>
      {tab === "ndr" ? <NdrTab /> : <DisputesTab />}
    </>
  );
}
