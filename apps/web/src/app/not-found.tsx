import React from "react";
import Link from "next/link";
import { BrandLogo } from "@/components/common/BrandLogo";
import "./not-found.css";

/** 404 page: dark brand look with a ghost "404" behind the words. */
export default function NotFound() {
  return (
    <main className="nf">
      <span className="nf-ghost" aria-hidden="true">404</span>
      <div className="nf-inner">
        <Link href="/" className="nf-logo" aria-label="CULTRAVEN home"><BrandLogo height={40} tone="light" /></Link>
        <p className="nf-eyebrow">PAGE NOT FOUND</p>
        <h1 className="nf-title">LOST IN THE CULT</h1>
        <p className="nf-text">This page doesn&apos;t exist. The drops do.</p>
        <Link href="/collections/all" className="cv-btn cv-btn-light">BACK TO SHOP</Link>
      </div>
    </main>
  );
}
