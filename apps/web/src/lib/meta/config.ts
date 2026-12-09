/**
 * Meta (Facebook) Pixel + Conversions API: settings shared by the browser and the server.
 *
 * The Pixel / dataset id is public (it is in every page's source), so it can live in code. The Conversions API
 * access token is a secret: it is read only on the server from META_CAPI_ACCESS_TOKEN and is never sent to the browser.
 */

const DEFAULT_PIXEL_ID = "2253361212732010"; // "Cultraven Pixel" dataset in Meta Events Manager

const id = (process.env.NEXT_PUBLIC_META_PIXEL_ID ?? "").trim();
export const META_PIXEL_ID = /^\d{10,20}$/.test(id) ? id : DEFAULT_PIXEL_ID;

export const META_CURRENCY = "INR";

/** The cookie banner stores the visitor's choice here ("accepted" / "declined"). Nothing is sent to Meta without "accepted". */
export const CONSENT_KEY = "cultraven_cookie_consent";

/**
 * What the Meta catalog calls a product. Must match the "id" column of the catalog feed:
 *   "id"      the product's database id (default)
 *   "slug"    the product's web address name, e.g. moonlit-raven-oversized-tee
 *   "variant" slug-SIZE-COLOUR, one catalog item per size and colour, e.g. moonlit-raven-oversized-tee-XL-JAGUAR-BLACK
 */
export type ContentIdMode = "id" | "slug" | "variant";
const mode = (process.env.NEXT_PUBLIC_META_CONTENT_ID ?? "").trim().toLowerCase();
export const CONTENT_ID_MODE: ContentIdMode = mode === "slug" || mode === "variant" ? mode : "id";

export interface ContentRef { productId: string; slug: string; size?: string; color?: string }

export function metaContentId(p: ContentRef, m: ContentIdMode = CONTENT_ID_MODE): string {
  if (m === "slug") return p.slug;
  if (m === "variant") return `${p.slug}-${p.size || "Free Size"}-${(p.color || "default").toUpperCase().replace(/\s+/g, "-")}`;
  return p.productId;
}

export type MetaEventName =
  | "PageView" | "ViewContent" | "Search" | "AddToCart" | "AddToWishlist" | "InitiateCheckout" | "AddPaymentInfo" | "Purchase";

/** Events the browser may ask the server to forward. Purchase is deliberately absent: it is built on the server from the saved order. */
export const BROWSER_FORWARDED: readonly MetaEventName[] = ["PageView", "ViewContent", "Search", "AddToCart", "AddToWishlist", "InitiateCheckout", "AddPaymentInfo"];

export interface MetaContent { id: string; quantity: number; item_price: number }
export interface MetaCustomData {
  value?: number;
  currency?: string;
  content_ids?: string[];
  contents?: MetaContent[];
  content_type?: "product";
  content_name?: string;
  content_category?: string;
  search_string?: string;
  num_items?: number;
  order_id?: string;
  size?: string;
  color?: string;
}

export const rupees = (paise: number) => Math.round(paise) / 100;
