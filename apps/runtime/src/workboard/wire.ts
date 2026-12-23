import type { WbStoredRow } from "@agency_hub_core/db";
import { visible, type WbKindName, type WbViewer, type WbWireDoc, type WireRow } from "@agency_hub_core/shared";

import type { WbKind } from "./kind.ts";
import { WB_KINDS } from "./registry.ts";

const KINDS = new Map<WbKindName, WbKind>(WB_KINDS.map((kind) => [kind.kind, kind]));

/** The kind as this release computes it; undefined — it has none. */
export const wbKindOf = (name: WbKindName): WbKind | undefined => KINDS.get(name);

/**
 * The one way a row leaves the server: whether this reader has it, then what of it. What is the owner's alone is taken off
 * before the kind chooses the fields, so no `forViewer` can hand it to anybody else.
 */
export function wireOf(row: WbStoredRow, viewer: WbViewer): WireRow | null {
  const kind = KINDS.get(row.kind);
  if (kind === undefined || !visible(row.audience, viewer)) return null;
  return {
    k: row.kind,
    i: row.key,
    ...(row.pageId === null ? {} : { p: row.pageId }),
    ...(row.userId === null ? {} : { u: row.userId }),
    ...(row.day === null ? {} : { d: row.day }),
    r: row.rev,
    x: kind.forViewer({ ...row, ownerDoc: viewer.owner ? row.ownerDoc : null }, viewer) as WbWireDoc<WbKindName>,
  };
}
