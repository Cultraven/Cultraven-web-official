/**
 * NewsletterBand: the "Join the cult" band on the home page. A dark picture with the words on the left and an email sign-up.
 * Everything (words, button, pictures, on/off) comes from the database (home.newsletter); no record or switched off -> nothing is shown.
 * Sign-ups go to the same list as the footer (POST /api/newsletter), so they appear in Admin -> Subscribers.
 */
import React from "react";
import { NewsletterForm } from "./NewsletterForm";

export interface NewsletterContent {
  enabled?: boolean;
  eyebrow?: string;
  heading?: string;
  text?: string;
  buttonLabel?: string;
  image?: string;
  imagePhone?: string;
}

export function NewsletterBand({ content }: { content: NewsletterContent | null | undefined }) {
  if (!content || content.enabled === false || !content.heading) return null;
  const wide = content.image || "";
  const phone = content.imagePhone || "";
  return (
    <section className="nl-band" aria-labelledby="nl-heading">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {wide ? <img className={phone ? "nl-bg nl-bg-wide" : "nl-bg"} src={wide} alt="" loading="lazy" decoding="async" /> : null}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {phone ? <img className="nl-bg nl-bg-phone" src={phone} alt="" loading="lazy" decoding="async" /> : null}
      <div className="nl-copy">
        {content.eyebrow ? <p className="nl-eyebrow">{content.eyebrow}</p> : null}
        <h2 id="nl-heading" className="nl-title">{content.heading}</h2>
        {content.text ? <p className="nl-text">{content.text}</p> : null}
        <NewsletterForm buttonLabel={content.buttonLabel || "SUBSCRIBE"} />
      </div>
    </section>
  );
}
