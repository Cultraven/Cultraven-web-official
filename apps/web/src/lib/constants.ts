export const FREE_SHIPPING_THRESHOLD = 199900; // ₹1,999 (owner decision 2026-12-31): an order of this much or more ships free
// Delivery and COD fees depend on the delivery place and parcel size: see lib/shipping.ts
/** Cash on Delivery is offered up to this order total (incl. COD fee). Owner approved the suggested ₹3,000 on 2026-12-30 (rules file, section 2). */
export const COD_MAX_LIMIT = 300000; // ₹3,000
/** Most pieces of one product (same size and colour) in one order line. Owner approved the suggested 5. */
export const MAX_QTY_PER_LINE = 5;

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;
/** The same numbers as text ("₹1,999"), so no page, description or FAQ answer can drift from what checkout really charges. */
export const FREE_SHIPPING_LABEL = rupees(FREE_SHIPPING_THRESHOLD);
export const COD_MAX_LABEL = rupees(COD_MAX_LIMIT);
