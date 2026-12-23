import { createHash } from "node:crypto";

import { findPageSummaryByLabel } from "@agency_hub_core/db";
import { packViewer, type WbKindName, type WbNeed, type WbRevoked, type WbScope, type WbViewer } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { canAccessPage, type HumanAuthPrincipal } from "../services/auth.ts";
import { resolveFanOnPage } from "../services/custom-orders/index.ts";
import { ForbiddenError, NotFoundError } from "../services/errors.ts";
import { narrowNeeds } from "./depths.ts";
import { WB_KINDS } from "./registry.ts";
import { servedFromRows } from "./rows-read.ts";
import { wbViewerOf } from "./viewer.ts";

/** What a request asks to be shown: everything the person has, or what goes with one chat. */
export interface WbReaderAsk {
  scope: WbScope;
  page?: string | undefined;
  fan?: string | undefined;
}

export interface WbReader {
  viewer: WbViewer;
  /** `narrow`: these parts and nothing else. Null — every row the viewer sees. */
  only: readonly WbNeed[] | null;
}

/**
 * Whoever asks for the rows, by the rights they have at this moment. Refused: whoever is not served from the rows (404, as
 * if there were no such address), a device token that asks for more than what goes with a chat (403).
 */
export async function wbReaderOf(app: AppContext, principal: HumanAuthPrincipal, ask: WbReaderAsk): Promise<WbReader> {
  if (!await servedFromRows(app, principal)) throw new NotFoundError();
  if (ask.scope === "all") {
    if (principal.authMethod !== "session") throw new ForbiddenError("A device token reads the rows with scope=narrow");
    return { viewer: await wbViewerOf(app, principal), only: null };
  }
  const [viewer, chat] = await Promise.all([wbViewerOf(app, principal), chatOf(app, principal, ask)]);
  return {
    // The owner beside a chat is one more person who works there; the chat's own page is theirs to read.
    viewer: {
      ...viewer, owner: false, assignedPages: new Set(principal.assignedPageIds),
      chatPages: new Set([...viewer.chatPages ?? [], ...(chat === null ? [] : [chat.pageId])]),
    },
    only: narrowNeeds({ ...viewer, assignedPages: new Set(principal.assignedPageIds) }, chat, new Date()),
  };
}

/** The open chat. A page the person does not work on is not found; a fan Hub has not met yet has no row. */
async function chatOf(app: AppContext, principal: HumanAuthPrincipal, { page, fan }: WbReaderAsk): Promise<{ pageId: number; fanId: number | null } | null> {
  if (page === undefined) return null;
  const known = await findPageSummaryByLabel(app.db, page);
  if (known === null || !canAccessPage(principal, known.id)) throw new NotFoundError(`Page "${page}" was not found`);
  const found = fan === undefined ? null : await resolveFanOnPage(app.db, { pageLabel: page, fan });
  return { pageId: known.id, fanId: found?.fanId ?? null };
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
  if ((before.owner && !after.owner) || (before.ledPages.size > 0 && after.ledPages.size === 0)) return every;
  const pages = new Set<number>();
  for (const list of ["pages", "assignedPages", "chatPages", "customsPages"] as const) {
    const lost = lostOf(before[list], after[list]);
    if (lost === null) return every;
    for (const page of lost) pages.add(page);
  }
  const bindings = lostOf(before.sourceBindings, after.sourceBindings);
  const users = new Set([...lostOf(before.reportUsers, after.reportUsers) ?? [], ...lostOf(before.ownLogins, after.ownLogins) ?? []]);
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
