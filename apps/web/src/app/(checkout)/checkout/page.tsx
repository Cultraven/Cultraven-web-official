"use client";
/**
 * Checkout — /checkout (whole cart) and /checkout?mode=buy-now (BUY NOW: one item, cart untouched).
 *
 * Signed-in only (middleware sends visitors to login/register and brings them back here).
 *   1. Address   — pick a saved address (or fix/edit it) or add a new one (optionally saved to the address book)
 *   2. Review    — choose payment (Cash on Delivery now; online when Razorpay keys are added) and confirm
 *
 * Validation is layered: this page runs the same rules as the server (lib/address-validation) inline and blocks Continue /
 * Place Order; the server (create-order zod schema) re-validates everything, re-prices from the catalogue and refuses sold-out
 * items, and answers 503 to online payment until Razorpay is configured. This page only ever displays estimates.
 */
import { BrandLogo } from "@/components/common/BrandLogo";
import React, { useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCartStore } from "@/store/cart";
import { useBuyNowStore } from "@/store/buyNow";
import { validateCoupon } from "@/lib/promotion-service";
import { FREE_SHIPPING_THRESHOLD, COD_MAX_LIMIT } from "@/lib/constants";
import { codFeeFor, shippingFeePaise } from "@/lib/shipping";
import { canonicalState, firstAddressError, validateAddress, type AddressValues } from "@/lib/address-validation";
import { AddressFields } from "@/components/address/AddressFields";
import { trackMeta, lineData, metaBrowserIds, hasConsent } from "@/lib/meta/pixel";
import { useAddressDraft, type AddressDraft, type AddressLabel } from "@/components/address/useAddressDraft";

const fmt = (p: number) => `₹${(p / 100).toLocaleString("en-IN")}`;
const MAX_SAVED = 10;

interface Addr { id: string; label: string; name: string; line1: string; line2: string; city: string; state: string; pincode: string; phone: string; isDefault: boolean }
const asLabel = (l: string): AddressLabel => (l === "Work" || l === "Other" ? l : "Home");

function loadRazorpayScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (document.getElementById("razorpay-script")) return resolve();
    const s = document.createElement("script");
    s.id = "razorpay-script";
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Could not load the payment window"));
    document.head.appendChild(s);
  });
}

export default function CheckoutPage() {
  const router = useRouter();

  // ── What is being bought ──
  const { items: bagItems, couponCode: bagCoupon } = useCartStore();
  const buyNowItem = useBuyNowStore((s) => s.item);
  const [buyNow, setBuyNow] = useState<boolean | null>(null); // null until the URL is read on the client
  useEffect(() => {
    const isBuyNow = new URLSearchParams(window.location.search).get("mode") === "buy-now";
    if (!isBuyNow) useBuyNowStore.getState().clear(); // a stale express item must never leak into a cart checkout
    setBuyNow(isBuyNow);
  }, []);
  const items = buyNow ? (buyNowItem ? [buyNowItem] : []) : bagItems;
  const couponCode = buyNow ? null : bagCoupon;
  useEffect(() => {
    if (buyNow === null) return;
    if (items.length === 0) router.replace(buyNow ? "/collections/all" : "/cart");
  }, [buyNow, items.length, router]);

  // InitiateCheckout: once when the checkout opens with something to buy
  const startedCheckout = useRef(false);
  useEffect(() => {
    if (buyNow === null || items.length === 0 || startedCheckout.current) return;
    startedCheckout.current = true;
    trackMeta("InitiateCheckout", lineData(items.map((i) => ({ productId: i.productId, slug: i.slug, size: i.size, color: i.color, title: i.title, pricePaise: i.pricePaise, quantity: i.quantity }))));
  }, [buyNow, items]);

  // ── Account, addresses, payment options ──
  const [me, setMe] = useState<{ email: string; firstName: string; lastName: string } | null>(null);
  const [addresses, setAddresses] = useState<Addr[] | null>(null);
  const [online, setOnline] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    const get = (u: string) => fetch(u, { cache: "no-store", signal: ac.signal }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    get("/api/account/me").then((d) => setMe(d?.me ?? { email: "", firstName: "", lastName: "" }));
    get("/api/account/addresses").then((d) => setAddresses(d?.addresses ?? []));
    get("/api/payments/config").then((d) => setOnline(!!d?.online));
    return () => ac.abort();
  }, []);

  const [step, setStep] = useState<1 | 2>(1);
  const [selectedId, setSelectedId] = useState<string | "new">("new");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saveToBook, setSaveToBook] = useState(true);
  const [summary, setSummary] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [method, setMethod] = useState<"cod" | "razorpay">("cod");
  const [placing, setPlacing] = useState(false);
  const [error, setError] = useState("");
  const idemKey = useRef<string>("");
  // Cash on Delivery is confirmed with a 6-digit code emailed to the customer (lib/cod-otp.ts). The token it returns is used for ONE order.
  const codToken = useRef("");
  const [otp, setOtp] = useState<{ stage: "idle" | "asking" | "sent" | "checking"; code: string; msg: string; to: string; wait: number }>({ stage: "idle", code: "", msg: "", to: "", wait: 0 });
  useEffect(() => { // resend countdown
    if (otp.wait <= 0) return;
    const id = setTimeout(() => setOtp((o) => ({ ...o, wait: Math.max(0, o.wait - 1) })), 1000);
    return () => clearTimeout(id);
  }, [otp.wait]);
  const placed = useRef(false);
  const paymentInfoSent = useRef(false);
  const inflight = useRef(false); // synchronous guard: two clicks in one tick can't both pass `placing`
  const savedKey = useRef("");
  const stash = useRef<AddressDraft | null>(null); // a half-typed new address survives a detour to "Edit"

  const form = useAddressDraft();
  const fullName = me ? [me.firstName, me.lastName].filter(Boolean).join(" ") : "";

  /** Every saved address is re-checked against today's rules: old data that fails is flagged and can't be shipped to until fixed. */
  const savedCheck = useMemo(() => {
    const m = new Map<string, ReturnType<typeof validateAddress>>();
    for (const a of addresses ?? []) m.set(a.id, validateAddress(a));
    return m;
  }, [addresses]);

  // Preselect the default saved address (first one that is valid); prefill the new-address form with the account name.
  const prefilled = useRef(false);
  useEffect(() => {
    if (addresses === null || me === null || prefilled.current) return;
    prefilled.current = true;
    const ordered = [...addresses.filter((a) => a.isDefault), ...addresses.filter((a) => !a.isDefault)];
    const firstValid = ordered.find((a) => validateAddress(a).ok);
    if (firstValid) setSelectedId(firstValid.id);
    if (fullName) form.setField("name", fullName);
  }, [addresses, me]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen: Addr | null = selectedId === "new" ? null : addresses?.find((a) => a.id === selectedId) ?? null;
  const showForm = selectedId === "new" || editingId !== null;

  /** The validated, normalised address that will be shipped to — null until it passes every rule. */
  const newCheck = useMemo(() => validateAddress(form.draft), [form.draft]);
  const shipTo: AddressValues | null = useMemo(() => {
    if (selectedId === "new") return newCheck.ok ? newCheck.value : null;
    if (editingId) return null;
    const c = chosen ? savedCheck.get(chosen.id) : null;
    return c?.ok ? c.value : null;
  }, [selectedId, editingId, newCheck, chosen, savedCheck]);

  useEffect(() => { if (step === 2 && !shipTo) setStep(1); }, [step, shipTo]);

  // ── Delivery check from the server: can we deliver here, COD there, what delivery costs (display only; the order route decides) ──
  type ServerQuote = { ok: true; shippingPaise: number; codFeePaise: number | null; codAvailable: boolean; etaDays: number | null } | { ok: false; error: string };
  const [serverQuote, setServerQuote] = useState<{ key: string; q: ServerQuote } | null>(null);
  const quoteKey = shipTo && items.length ? JSON.stringify([shipTo.pincode, shipTo.city, shipTo.state, method, couponCode ?? "", items.map((i) => [i.slug, i.size, i.quantity])]) : "";
  useEffect(() => {
    if (!quoteKey || !shipTo) return;
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/api/shipping/quote", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pincode: shipTo.pincode, city: shipTo.city, state: shipTo.state, paymentMethod: method, couponCode: couponCode || undefined, items: items.map((i) => ({ slug: i.slug, quantity: i.quantity, size: i.size || "Free Size" })) }),
        });
        const d = await res.json().catch(() => null);
        if (stale || !res.ok || !d) return; // keep the local estimate; the server still checks at order time
        setServerQuote({ key: quoteKey, q: d.ok ? { ok: true, shippingPaise: Number(d.shippingPaise), codFeePaise: method === "cod" && Number.isFinite(Number(d.codFeePaise)) ? Number(d.codFeePaise) : null, codAvailable: d.codAvailable !== false, etaDays: typeof d.etaDays === "number" ? d.etaDays : null } : { ok: false, error: String(d.error || "We can't deliver to this pincode.") } });
      } catch { /* offline or server busy: the local estimate stays */ }
    }, 350);
    return () => { stale = true; clearTimeout(timer); };
  }, [quoteKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const sq = serverQuote && serverQuote.key === quoteKey ? serverQuote.q : null;

  // ── Totals (display only — the server recomputes) ──
  const t = useMemo(() => {
    const subtotal = items.reduce((s, i) => s + i.pricePaise * i.quantity, 0);
    const promo = validateCoupon(couponCode, subtotal);
    const discount = promo.isValid ? promo.discountPaise : 0;
    // Delivery depends on the delivery address (null = no address chosen yet; the server recomputes the real amount from the address).
    const pieces = items.reduce((s, i) => s + i.quantity, 0);
    const shipping: number | null = subtotal === 0 || subtotal >= FREE_SHIPPING_THRESHOLD ? 0 : shipTo ? (sq && sq.ok ? sq.shippingPaise : shippingFeePaise({ subtotalPaise: subtotal, quantity: pieces, to: shipTo })) : null;
    // The COD fee the server will really charge (ShipMaxx's COD surcharge + cushion, never below the rate-card fee). Until the server has answered for COD, the rate-card fee is shown: it is the minimum, so the real fee is never lower.
    const localCodFee = codFeeFor(subtotal - discount + (shipping ?? 0));
    const codFee = method === "cod" && sq && sq.ok && sq.codFeePaise !== null ? Math.max(sq.codFeePaise, localCodFee) : localCodFee;
    const codFeeIsMinimum = !(method === "cod" && sq && sq.ok && sq.codFeePaise !== null);
    const cod = method === "cod" ? codFee : 0;
    return { subtotal, discount, shipping, codFee, codFeeIsMinimum, cod, total: subtotal - discount + (shipping ?? 0) + cod };
  }, [items, couponCode, method, shipTo, sq]);
  const codAllowed = t.subtotal - t.discount + (t.shipping ?? 0) + t.codFee <= COD_MAX_LIMIT;
  useEffect(() => { if (!codAllowed && method === "cod" && online) setMethod("razorpay"); }, [codAllowed, method, online]);
  useEffect(() => { if (!online && method === "razorpay") setMethod("cod"); }, [online, method]); // online can't be chosen while Razorpay isn't configured

  // ── Address step ──
  const pickSaved = (id: string) => {
    if (editingId) { setEditingId(null); form.reset(stash.current ?? { name: fullName }); }
    setSelectedId(id); setSummary("");
  };
  const pickNew = () => {
    if (editingId) { setEditingId(null); form.reset(stash.current ?? { name: fullName }); }
    setSelectedId("new"); setSummary("");
  };
  const openEdit = (a: Addr) => {
    if (selectedId === "new" && !editingId) stash.current = { ...form.draft };
    setEditingId(a.id); setSelectedId(a.id); setSummary("");
    form.reset({ label: asLabel(a.label), name: a.name, phone: a.phone, pincode: a.pincode, city: a.city, state: canonicalState(a.state, a.pincode) ?? "", line1: a.line1, line2: a.line2 });
    form.showAllErrors();
    requestAnimationFrame(() => document.getElementById("co-name")?.scrollIntoView({ block: "center", behavior: "smooth" }));
  };
  const cancelEdit = () => {
    setEditingId(null); setSummary("");
    form.reset(stash.current ?? { name: fullName });
    const ordered = [...(addresses ?? []).filter((a) => a.isDefault), ...(addresses ?? []).filter((a) => !a.isDefault)];
    const firstValid = ordered.find((a) => validateAddress(a).ok);
    setSelectedId(firstValid?.id ?? "new");
  };

  const saveEdit = async () => {
    const a = addresses?.find((x) => x.id === editingId);
    if (!a || savingEdit) return;
    const r = form.validateAll();
    if (!r.ok) { setSummary(`Please fix ${Object.keys(r.errors).length === 1 ? "the highlighted field" : "the highlighted fields"} to continue.`); return; }
    setSavingEdit(true);
    try {
      const res = await fetch(`/api/account/addresses/${a.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: form.draft.label, name: r.value.name, phone: r.value.phone, pincode: r.value.pincode, city: r.value.city, state: r.value.state, line1: r.value.line1, line2: r.value.line2, isDefault: a.isDefault }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        form.setServerErrors(data.issues);
        setSummary(typeof data.error === "string" ? data.error : "Could not save the address. Please try again.");
        return;
      }
      const updated = data.address as Addr;
      setAddresses((list) => (list ?? []).map((x) => (x.id === updated.id ? updated : x)));
      setEditingId(null); setSelectedId(updated.id); setSummary("");
      setStep(2);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch {
      setSummary("Network error — your changes were not saved. Please try again.");
    } finally {
      setSavingEdit(false);
    }
  };

  const continueToReview = (e: React.FormEvent) => {
    e.preventDefault();
    setSummary("");
    if (editingId) { void saveEdit(); return; }
    if (selectedId === "new") {
      const r = form.validateAll();
      if (!r.ok) { setSummary(`Please fix ${Object.keys(r.errors).length === 1 ? "the highlighted field" : "the highlighted fields"} to continue.`); return; }
    } else {
      if (!chosen) { setSummary("Choose a delivery address or add a new one."); return; }
      const c = savedCheck.get(chosen.id);
      if (!c || !c.ok) { setSummary(`This saved address needs fixing${c && !c.ok ? ` (${firstAddressError(c.errors)})` : ""}. Tap Edit to correct it.`); return; }
    }
    setStep(2);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const askCode = async () => {
    if (!shipTo || otp.stage === "asking") return;
    setError(""); setOtp((o) => ({ ...o, stage: "asking", msg: "" }));
    try {
      const res = await fetch("/api/cod/otp/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: shipTo.phone }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setOtp((o) => ({ ...o, stage: o.to ? "sent" : "idle", msg: typeof d.error === "string" ? d.error : "Could not send the code. Please try again.", wait: typeof d.retryAfterSec === "number" ? Math.min(60, d.retryAfterSec) : o.wait })); return; }
      setOtp({ stage: "sent", code: "", msg: "", to: String(d.to ?? "your email"), wait: 30 });
    } catch { setOtp((o) => ({ ...o, stage: o.to ? "sent" : "idle", msg: "No connection. Please check your internet and try again." })); }
  };
  const confirmCode = async (typedCode?: string) => {
    if (!shipTo || otp.stage !== "sent") return;
    if (codToken.current) { await placeOrder(); return; } // already confirmed; an earlier attempt failed for another reason (stock, network...)
    const code = typedCode ?? otp.code; // typedCode: the 6th digit was just typed, so the state has not caught up yet
    if (!/^\d{6}$/.test(code)) { setOtp((o) => ({ ...o, msg: "Enter the 6-digit code from your email." })); return; }
    setOtp((o) => ({ ...o, stage: "checking", msg: "" }));
    try {
      const res = await fetch("/api/cod/otp/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: shipTo.phone, code }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || typeof d.codToken !== "string") { setOtp((o) => ({ ...o, stage: "sent", code: "", msg: typeof d.error === "string" ? d.error + (typeof d.triesLeft === "number" ? ` ${d.triesLeft} tries left.` : "") : "Could not check the code. Please try again." })); return; }
      codToken.current = d.codToken;
      await placeOrder();
    } catch { setOtp((o) => ({ ...o, stage: "sent", msg: "No connection. Please check your internet and try again." })); }
  };

  // ── Place order ──
  const ready = buyNow !== null && items.length > 0 && me !== null && addresses !== null;
  const blocker = useMemo(() => {
    if (!ready) return "Still loading — one moment.";
    if (items.length === 0 || items.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1)) return "Your cart is empty — add an item before checking out.";
    if (!shipTo) return "Add a valid delivery address first.";
    if (!me?.email) return "We couldn't load your account details. Please refresh the page.";
    if (sq && !sq.ok) return sq.error;
    if (method === "razorpay" && !online) return "Online payment isn't available yet — please choose Cash on Delivery.";
    if (method === "cod" && !codAllowed) return online ? "Cash on Delivery isn't available for this order value — please pay online." : `Cash on Delivery isn't available above ${fmt(COD_MAX_LIMIT)}, and online payment isn't available yet.`;
    return "";
  }, [ready, items, shipTo, me, method, online, codAllowed, sq]);

  const placeOrder = async () => {
    if (inflight.current || placed.current) return;
    if (blocker || !shipTo) { setError(blocker || "Add a valid delivery address first."); return; }
    inflight.current = true;
    setPlacing(true);
    setError("");
    if (!idemKey.current) idemKey.current = crypto.randomUUID();
    // AddPaymentInfo: the shopper confirmed their payment choice (once per order attempt)
    if (!paymentInfoSent.current) {
      paymentInfoSent.current = true;
      trackMeta("AddPaymentInfo", lineData(items.map((i) => ({ productId: i.productId, slug: i.slug, size: i.size, color: i.color, title: i.title, pricePaise: i.pricePaise, quantity: i.quantity }))));
    }
    const done = () => { inflight.current = false; setPlacing(false); };
    try {
      // Save a new address to the book first (best-effort — never blocks the order; never duplicated on retry).
      const key = JSON.stringify(shipTo);
      if (selectedId === "new" && saveToBook && savedKey.current !== key && (addresses?.length ?? 0) < MAX_SAVED) {
        savedKey.current = key;
        fetch("/api/account/addresses", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label: form.draft.label, name: shipTo.name, line1: shipTo.line1, line2: shipTo.line2, city: shipTo.city, state: shipTo.state, pincode: shipTo.pincode, phone: shipTo.phone, isDefault: (addresses?.length ?? 0) === 0 }) }).catch(() => {});
      }
      const res = await fetch("/api/razorpay/create-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: items.map((i) => ({ slug: i.slug, quantity: i.quantity, size: i.size || "Free Size", color: i.color || "Default" })),
          name: shipTo.name,
          email: me?.email ?? "",
          phone: shipTo.phone,
          address: { line1: shipTo.line1, line2: shipTo.line2, city: shipTo.city, state: shipTo.state, pincode: shipTo.pincode },
          paymentMethod: method,
          couponCode: couponCode || undefined,
          idempotencyKey: idemKey.current,
          ...(method === "cod" && codToken.current ? { codToken: codToken.current } : {}),
          // lets the server report the Purchase to Meta once the order is confirmed (only when the shopper accepted cookies)
          ...(hasConsent() ? { tracking: { consent: true, ...metaBrowserIds(), sourceUrl: window.location.origin + "/order-success" } } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = typeof data.error === "string" ? data.error : "Could not place your order. Please try again.";
        if (data.code === "COD_OTP_REQUIRED") { codToken.current = ""; setOtp({ stage: "idle", code: "", msg: "", to: "", wait: 0 }); }
        // The server's address/contact rules rejected it: go back to the form with the reason (it's authoritative).
        if (res.status === 422 && data.issues && Object.keys(data.issues).some((k) => /^(name|phone|address)/.test(k))) {
          done();
          setStep(1);
          if (selectedId === "new" || editingId) form.setServerErrors(data.issues);
          setSummary(selectedId === "new" ? msg : `${msg} Tap Edit on the address to fix it.`);
          return;
        }
        throw new Error(msg);
      }

      if (method === "cod") {
        placed.current = true; // stay "in flight" — the page navigates away
        router.replace(`/order-success?orderId=${data.orderId}`);
        return;
      }

      await loadRazorpayScript();
      const rz = new (window as any).Razorpay({
        key: data.keyId, amount: data.amount, currency: data.currency, name: "CULTRAVEN", description: "Order payment", order_id: data.orderId,
        prefill: { name: shipTo.name, email: me?.email, contact: shipTo.phone },
        theme: { color: "#172554" },
        handler: async (r: any) => {
          try {
            const v = await fetch("/api/razorpay/verify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ razorpay_order_id: r.razorpay_order_id, razorpay_payment_id: r.razorpay_payment_id, razorpay_signature: r.razorpay_signature }) });
            if (!v.ok) throw new Error("We couldn't verify your payment. If money was deducted it will be refunded or the order confirmed shortly.");
            placed.current = true;
            router.replace(`/order-success?orderId=${data.dbOrderId}`);
          } catch (e: any) { setError(e.message); done(); }
        },
        modal: { ondismiss: () => { done(); setError("Payment cancelled. You can try again."); } },
      });
      rz.open();
    } catch (e: any) {
      setError(e.message || "Something went wrong. Please try again.");
      done();
    }
  };

  return (
    <div className="co">
      <header className="co-top">
        <Link href="/" className="co-brand" aria-label="CULTRAVEN home"><BrandLogo height={28} tone="light" /></Link>
        <span className="co-secure">{buyNow ? "EXPRESS CHECKOUT" : "SECURE CHECKOUT"}</span>
      </header>

      <div className="co-layout checkout-layout">
        <main className="co-main">
          <ol className="co-steps" aria-label="Checkout steps">
            <li className={step === 1 ? "on" : "done"}><span>1</span> Address</li>
            <li className={step === 2 ? "on" : ""}><span>2</span> Review &amp; pay</li>
          </ol>

          {!ready ? (
            <div className="co-card"><div className="skel" style={{ height: 120 }} /></div>
          ) : step === 1 ? (
            <form onSubmit={continueToReview} noValidate>
              <h1 className="co-h">Where should we deliver?</h1>
              <p className="co-sub">Signed in as <b>{me?.email}</b></p>

              {addresses!.length > 0 ? (
                <div className="co-addrs" role="radiogroup" aria-label="Saved addresses">
                  {addresses!.map((a) => {
                    const chk = savedCheck.get(a.id);
                    const bad = !!chk && !chk.ok;
                    return (
                      <div key={a.id} className={`co-addr ${selectedId === a.id && !editingId ? "on" : ""} ${bad ? "af-bad" : ""} ${editingId === a.id ? "af-editing" : ""}`}>
                        <label className="af-addr-pick">
                          <input type="radio" name="addr" checked={selectedId === a.id} disabled={bad} onChange={() => pickSaved(a.id)} />
                          <div>
                            <b>{a.name} <em>{a.label}</em>{a.isDefault ? <em className="def">Default</em> : null}</b>
                            <p>{a.line1}{a.line2 ? `, ${a.line2}` : ""}, {a.city}, {a.state} {a.pincode}</p>
                            <small>Phone: {a.phone}</small>
                            {bad && chk && !chk.ok ? <small className="af-bad-msg">Needs fixing: {firstAddressError(chk.errors)}</small> : null}
                          </div>
                        </label>
                        <button type="button" className={`co-link af-edit ${bad ? "is-fix" : ""}`} onClick={() => openEdit(a)} aria-label={`${bad ? "Fix" : "Edit"} address for ${a.name}`}>{bad ? "Fix" : "Edit"}</button>
                      </div>
                    );
                  })}
                  <label className={`co-addr ${selectedId === "new" ? "on" : ""}`}>
                    <input type="radio" name="addr" checked={selectedId === "new"} onChange={pickNew} />
                    <div><b>+ Add a new address</b></div>
                  </label>
                </div>
              ) : null}

              {showForm ? (
                <div className="co-card">
                  {editingId ? <div className="co-row"><h2>Edit address</h2><button type="button" className="co-link" onClick={cancelEdit}>Cancel</button></div> : null}
                  <AddressFields f={form} idPrefix="co" disabled={savingEdit} />
                  {selectedId === "new" && !editingId ? (
                    (addresses?.length ?? 0) >= MAX_SAVED ? (
                      <p className="co-fine">Your address book is full ({MAX_SAVED} saved) — this address will be used for this order only.</p>
                    ) : (
                      <label className="co-check"><input type="checkbox" checked={saveToBook} onChange={(e) => setSaveToBook(e.target.checked)} /> Save this address to my account</label>
                    )
                  ) : null}
                </div>
              ) : null}

              {summary ? <p role="alert" className="af-summary" style={{ marginBottom: "1rem" }}>{summary}</p> : null}

              <button type="submit" className="cv-btn cv-btn-navy co-cta" disabled={savingEdit}>
                {editingId ? (savingEdit ? "SAVING…" : "Save & deliver to this address") : "Deliver to this address"}
              </button>
            </form>
          ) : (
            <div>
              <h1 className="co-h">Review &amp; place your order</h1>

              {shipTo ? (
                <section className="co-card">
                  <div className="co-row"><h2>Delivering to</h2><button type="button" className="co-link" onClick={() => setStep(1)} disabled={placing}>Change</button></div>
                  <p className="co-addr-txt"><b>{shipTo.name}</b><br />{shipTo.line1}{shipTo.line2 ? `, ${shipTo.line2}` : ""}<br />{shipTo.city}, {shipTo.state} {shipTo.pincode}<br />Phone: {shipTo.phone}</p>
                  <p className="co-sub" style={{ margin: 0 }}>Order updates go to <b>{me?.email}</b></p>
                </section>
              ) : null}

              <section className="co-card">
                <h2>Payment</h2>
                <div className="co-pay" role="radiogroup" aria-label="Payment method">
                  <label className={`co-addr ${method === "cod" ? "on" : ""} ${!codAllowed ? "off" : ""}`}>
                    <input type="radio" name="pay" checked={method === "cod"} disabled={!codAllowed || placing} onChange={() => setMethod("cod")} />
                    <div><b>Cash on Delivery</b><p>{codAllowed ? `Pay in cash when your order arrives. ${t.codFeeIsMinimum ? `Handling fee from ${fmt(t.codFee)}, shown exactly once you choose COD.` : `${fmt(t.codFee)} handling fee.`}` : `Not available above ${fmt(COD_MAX_LIMIT)}.`}</p></div>
                  </label>
                  <label className={`co-addr ${method === "razorpay" ? "on" : ""} ${!online ? "off" : ""}`}>
                    <input type="radio" name="pay" checked={method === "razorpay"} disabled={!online || placing} onChange={() => setMethod("razorpay")} />
                    <div><b>UPI / Cards / Netbanking {!online ? <em>Coming soon</em> : null}</b><p>Secure online payment via Razorpay.</p></div>
                  </label>
                </div>
              </section>

              {error ? <p role="alert" className="co-error">{error}</p> : null}
              {blocker && !placing ? <p role="status" className="co-fine" style={{ marginBottom: "0.5rem" }}>{blocker}</p> : null}

              {method === "cod" && (otp.stage === "sent" || otp.stage === "checking") ? (
                <div className="co-card" role="group" aria-label="Confirm Cash on Delivery">
                  <p style={{ margin: "0 0 0.5rem", fontWeight: 800 }}>Enter the 6-digit code we emailed to {otp.to}</p>
                  <input id="cod-otp-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp.code} disabled={otp.stage === "checking" || placing}
                    onChange={(e) => {
                      const v = e.target.value.replace(/\D/g, "").slice(0, 6);
                      setOtp((o) => ({ ...o, code: v, msg: "" }));
                      if (v.length === 6 && otp.stage === "sent" && !placing) void confirmCode(v); // the 6th digit completes the code: confirm without another click
                    }}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void confirmCode(); } }}
                    placeholder="6-digit code" style={{ width: "100%", letterSpacing: "0.4em", fontSize: "1.3rem", textAlign: "center", marginBottom: "0.6rem" }} />
                  {otp.msg ? <p role="alert" className="co-error">{otp.msg}</p> : null}
                  <button type="button" onClick={() => void confirmCode()} disabled={otp.stage === "checking" || placing || (otp.code.length !== 6 && !codToken.current)} className="cv-btn cv-btn-navy co-cta" id="checkout-confirm-cod-btn">
                    {otp.stage === "checking" || placing ? "PLACING YOUR ORDER…" : `CONFIRM & PLACE ORDER · PAY ${fmt(t.total)} ON DELIVERY`}
                  </button>
                  <button type="button" className="co-link" onClick={askCode} disabled={otp.wait > 0 || otp.stage === "checking" || placing}>{otp.wait > 0 ? `Send a new code in ${otp.wait}s` : "Send a new code"}</button>
                </div>
              ) : (
                <>
                  {method === "cod" && otp.msg ? <p role="alert" className="co-error">{otp.msg}</p> : null}
                  <button type="button" onClick={method === "cod" ? askCode : () => void placeOrder()} disabled={placing || otp.stage === "asking" || !!blocker} className="cv-btn cv-btn-navy co-cta" id="checkout-place-order-btn">
                    {placing ? "PLACING YOUR ORDER…" : method === "cod" ? (otp.stage === "asking" ? "SENDING CODE…" : `CONFIRM WITH EMAIL CODE · PAY ${fmt(t.total)} ON DELIVERY`) : `PAY ${fmt(t.total)}`}
                  </button>
                  {method === "cod" ? <p className="co-fine">For your safety we email a 6-digit code to confirm Cash on Delivery orders.</p> : null}
                </>
              )}
              <p className="co-fine">By placing your order you agree to our <Link href="/pages/terms">Terms</Link> and <Link href="/pages/returns">7-day return policy</Link>.</p>
            </div>
          )}
        </main>

        <aside className="co-side">
          <h2 className="co-side-h">Order summary</h2>
          <div className="co-items">
            {items.map((item) => (
              <div key={item.sku} className="co-item">
                <div className="co-thumb"><Image src={item.image} alt="" fill sizes="64px" style={{ objectFit: "cover" }} /><span>{item.quantity}</span></div>
                <div><b>{item.title}</b><small>{[item.size, item.color].filter(Boolean).join(" · ")}</small></div>
                <b>{fmt(item.pricePaise * item.quantity)}</b>
              </div>
            ))}
          </div>
          <dl className="co-tot">
            <div><dt>Subtotal</dt><dd>{fmt(t.subtotal)}</dd></div>
            {t.discount > 0 ? <div><dt>Discount ({couponCode})</dt><dd>−{fmt(t.discount)}</dd></div> : null}
            <div><dt>Shipping</dt><dd>{t.shipping === null ? "Added once you pick an address" : t.shipping === 0 ? "FREE" : fmt(t.shipping)}</dd></div>
            {t.cod > 0 ? <div><dt>COD fee</dt><dd>{fmt(t.cod)}</dd></div> : null}
            <div className="grand"><dt>Total</dt><dd>{fmt(t.total)}</dd></div>
          </dl>
          <p className="co-fine" style={{ textAlign: "right" }}>Inclusive of all taxes</p>
        </aside>
      </div>
    </div>
  );
}
