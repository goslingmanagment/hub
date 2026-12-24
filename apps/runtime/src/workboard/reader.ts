import { createHash } from "node:crypto";

import { packViewer, type WbKindName, type WbNeed, type WbRevoked, type WbScope, type WbViewer } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { ForbiddenError } from "../services/errors.ts";
import { narrowNeeds } from "./depths.ts";
import { WB_KINDS } from "./registry.ts";
import { wbViewerOf } from "./viewer.ts";

export interface WbReader {
  viewer: WbViewer;
  /** `narrow`: these parts and nothing else. Null — every row the viewer sees. */
  only: readonly WbNeed[] | null;
}

/**
 * Whoever asks for the rows, by the rights they have at this moment. Refused: a device token that asks for everything (403).
 */
export async function wbReaderOf(app: AppContext, principal: HumanAuthPrincipal, { scope }: { scope: WbScope }): Promise<WbReader> {
  if (scope === "all") {
    if (principal.authMethod !== "session") throw new ForbiddenError("A device token reads the rows with scope=narrow");
    return { viewer: await wbViewerOf(app, principal), only: null };
  }
  const viewer = await wbViewerOf(app, principal);
  // The owner beside a chat is one more person who works there.
  return { viewer: { ...viewer, owner: false, assignedPages: new Set(principal.assignedPageIds) }, only: narrowNeeds(viewer, new Date()) };
}

/** The print of what a reader sees and of what kinds. Another one — the rows they hold are not the ones they have now. */
export function wbRightsOf(viewer: WbViewer, kinds: Iterable<WbKindName>): string {
  return createHash("sha256").update(JSON.stringify([packViewer(viewer), [...kinds].sort()])).digest("hex").slice(0, 16);
}

/**
 * What the reader no longer has, to be forgotten at once; the rest of the difference comes with the rows asked for anew.
 * Rather too much than too little: a page lost for its conversations alone is named whole.
 */
export function wbLostBetween(before: WbViewer, after: WbViewer): WbRevoked[] {
  const every: WbRevoked[] = [{ kinds: WB_KINDS.map((kind) => kind.kind) }];
  if (before.userId !== after.userId || before.role !== after.role || before.personId !== after.personId) return every;
  if ((before.owner && !after.owner) || (before.ledPages.size > 0 && after.ledPages.size === 0) || (before.cardLogins.size > 0 && after.cardLogins.size === 0)) return every;
  const pages = new Set<number>();
  for (const list of ["pages", "assignedPages", "chatPages", "customsPages"] as const) {
    const lost = lostOf(before[list], after[list]);
    if (lost === null) return every;
    for (const page of lost) pages.add(page);
  }
  const bindings = lostOf(before.sourceBindings, after.sourceBindings);
  const users = new Set((["reportUsers", "ownLogins", "cardLogins"] as const).flatMap((list) => lostOf(before[list], after[list]) ?? []));
  return [
    ...(pages.size > 0 ? [{ pages: [...pages] }] : []),
    ...(users.size > 0 ? [{ users: [...users] }] : []),
    ...(bindings === null || bindings.length > 0 ? [{ kinds: ["source", "sourceFan", "sourceSync", "sourceView"] satisfies WbKindName[] }] : []),
  ];
}

/** Null — there was everything, and nobody can name what of it went. */
function lostOf(before: ReadonlySet<number> | null, after: ReadonlySet<number> | null): number[] | null {
  if (after === null) return [];
  return before === null ? null : [...before].filter((id) => !after.has(id));
}
