import type { WbStoredRow } from "@agency_hub_core/db";
import { journalOfSale, journalOfShift, visible, type WbPulseDoc, type WbSaleDoc, type WbShiftQualityDoc, type WbKindName, type WbViewer, type WbWireDoc, type WireRow } from "@agency_hub_core/shared";

import type { PulseStored } from "./kinds/pulse.ts";
import type { WbKind } from "./kind.ts";
import { WB_KINDS } from "./registry.ts";

const KINDS = new Map<WbKindName, WbKind>(WB_KINDS.map((kind) => [kind.kind, kind]));

/** The kind as this release computes it; undefined — it has none. */
export const wbKindOf = (name: WbKindName): WbKind | undefined => KINDS.get(name);

/**
 * The one way a row leaves the server: whether this reader has it, then what of it. What is the owner's alone is taken off
 * before the kind chooses the fields, so no `forViewer` can hand it to anybody else.
 */
export function wireOf(row: WbStoredRow, viewer: WbViewer, journal = false, roster = false): WireRow | null {
  const kind = KINDS.get(row.kind);
  if (kind === undefined || !visible(row.audience, viewer)) return null;
  // Stored login audiences can predate a role change. Never expand them here.
  if (viewer.customsPages !== null && !viewer.owner) {
    if (row.kind === "finding" && (row.pageId === null || !viewer.customPhases?.check.includes(row.pageId))) return null;
    if ((row.kind === "custom" || row.kind === "customDetail") && row.pageId === null && viewer.role !== "team_lead") return null;
  }
  // Don't compute a conversation's private quotes and fingerprint just to discard them.
  const source = { ...row, ownerDoc: viewer.owner ? row.ownerDoc : null };
  const pulse = roster && row.kind === "pulse" ? row.doc as PulseStored : null;
  if (pulse?.reading) source.doc = { ...pulse, reading: undefined };
  const doc = kind.forViewer(source, viewer) as WbWireDoc<WbKindName>;
  return {
    k: row.kind,
    i: row.key,
    ...(row.pageId === null ? {} : { p: row.pageId }),
    ...(row.userId === null ? {} : { u: row.userId }),
    ...(row.day === null ? {} : { d: row.day }),
    r: row.rev,
    x: pulse?.reading ? { ...doc as WbPulseDoc, reading: null }
      : journal && row.kind === "sale" ? journalOfSale(doc as WbSaleDoc)
      : journal && row.kind === "shiftQuality" && row.userId !== null && !viewer.ownLogins.has(row.userId)
        ? journalOfShift(doc as WbShiftQualityDoc, row.userId, viewer) : doc,
  };
}
