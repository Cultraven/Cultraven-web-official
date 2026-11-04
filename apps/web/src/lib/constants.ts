export const FREE_SHIPPING_THRESHOLD = 99900; // ₹999: an order of this much or more ships free
// Delivery and COD fees depend on the delivery place and parcel size: see lib/shipping.ts
export const COD_MAX_LIMIT = 500000; // ₹5,000

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;
/** The same numbers as text ("₹999"), so no page, description or FAQ answer can drift from what checkout really charges. */
export const FREE_SHIPPING_LABEL = rupees(FREE_SHIPPING_THRESHOLD);
export const COD_MAX_LABEL = rupees(COD_MAX_LIMIT);
