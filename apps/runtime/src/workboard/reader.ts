import { createHash } from "node:crypto";

import { packViewer, type WbKindName, type WbNeed, type WbScope, type WbViewer } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { ForbiddenError } from "../services/errors.ts";
import { narrowNeeds } from "./depths.ts";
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
