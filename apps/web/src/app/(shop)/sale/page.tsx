import type { Metadata } from "next";
import CategoryClient from "../category/[slug]/CategoryClient";
import { FREE_SHIPPING_LABEL } from "@/lib/constants";

export const metadata: Metadata = {
  title: "Sale",
  description: `Shop discounted t-shirts, hoodies and cargo pants at CULTRAVEN. Free delivery above ${FREE_SHIPPING_LABEL} and Cash on Delivery available.`,
};

export default function SalePage() {
  return <CategoryClient slug="sale" categoryName="Sale" />;
}
