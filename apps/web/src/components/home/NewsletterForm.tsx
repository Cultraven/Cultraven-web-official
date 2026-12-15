"use client";
/** Email sign-up used by the newsletter band. Saves to the shared newsletter list (POST /api/newsletter). */
import React, { useState } from "react";

type Status = "idle" | "sending" | "done" | "error";

export function NewsletterForm({ buttonLabel = "SUBSCRIBE" }: { buttonLabel?: string }) {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [message, setMessage] = useState("");

  async function send() {
    if (status === "sending") return;
    setStatus("sending"); setMessage("");
    try {
      const res = await fetch("/api/newsletter", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase(), interest: "Newsletter", page: typeof window !== "undefined" ? window.location.pathname : "" }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) { setStatus("done"); return; }
      setStatus("error"); setMessage(typeof data?.message === "string" && data.message ? data.message : "Something went wrong. Please try again.");
    } catch {
      setStatus("error"); setMessage("No connection. Please check your internet and try again.");
    }
  }

  if (status === "done") return <p className="nl-done" role="status">You&apos;re in. Welcome to the cult.</p>;

  return (
    <form className="nl-form" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <label htmlFor="nl-email" className="nl-sr">Email address</label>
      <input id="nl-email" className="nl-input" type="email" required autoComplete="email" inputMode="email" maxLength={254} placeholder="Your email address" value={email} onChange={(e) => setEmail(e.target.value)} />
      <button type="submit" className="cv-btn cv-btn-light nl-btn" disabled={status === "sending"}>{status === "sending" ? "SENDING…" : buttonLabel}</button>
      {status === "error" ? <p className="nl-error" role="alert">{message}</p> : null}
    </form>
  );
}
