import { millsFromDollarsRounded } from "@agency_hub_core/shared";

/** A person's terms as typed into the registry's forms: a share and a fix. */

/** «25» or «25,5» (%) → basis points; null — not a share. */
export function shareBasisPoints(text: string): number | null {
  const value = Number(text.trim().replace(",", "."));
  if (text.trim() === "" || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return Math.round(value * 100);
}

/** «5» or «5.50» ($) → mills; empty is 0; null — not a sum. */
export function fixMills(text: string): number | null {
  const trimmed = text.trim().replace(",", ".").replace(/^\$/, "");
  if (trimmed === "") return 0;
  const value = Number(trimmed);
  // «1e306» is a finite number of dollars and an infinite number of mills.
  if (!Number.isFinite(value * 1000) || value < 0) return null;
  return Number(millsFromDollarsRounded(value));
}

/** Basis points → «25» / «25,5» for an input and a line. */
export function shareText(basisPoints: number): string {
  return (basisPoints / 100).toLocaleString("ru-RU", { maximumFractionDigits: 2 });
}
