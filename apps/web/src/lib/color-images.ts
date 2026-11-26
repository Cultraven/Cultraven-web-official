/**
 * Photos per colour. A product can give each colour its own photos (Admin -> Products -> Colors: price & photos); picking that colour
 * on a card or on the product page then shows them. A colour without photos falls back to the product's normal pictures.
 */
export interface ColorWithImages { color: string; images?: string[] }

/** The photos saved for this colour (matched by name, ignoring case and spaces), or [] when there are none. */
export function imagesForColor(options: ColorWithImages[] | undefined | null, label: string | undefined | null): string[] {
  const want = String(label ?? "").trim().toLowerCase();
  if (!want) return [];
  const hit = (options ?? []).find((o) => String(o?.color ?? "").trim().toLowerCase() === want);
  return Array.isArray(hit?.images) ? hit!.images!.filter((u) => typeof u === "string" && u) : [];
}
