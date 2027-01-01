import { createHash } from "node:crypto";

import type { WbSignIn } from "@agency_hub_core/db";
import { packViewer, type WbKindName, type WbNeed, type WbScope, type WbViewer } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "../services/auth.ts";
import { ForbiddenError } from "../services/errors.ts";
import { narrowNeeds } from "./depths.ts";
import { wbRuleHash } from "./rule-hashes.ts";
import { wbViewerOf } from "./viewer.ts";

export interface WbReader {
  /** Internal only. The grant mark before resolving the credentials, and their original sign-in. */
  mark?: string | undefined;
  signIn?: WbSignIn;
  viewer: WbViewer;
  /** `narrow`: these parts and nothing else. Null — every row the viewer sees. */
  only: readonly WbNeed[] | null;
  /** A full Workboard tab that can read a colleague's figures without the underlying fan sets. */
  journal?: boolean;
}

/** Also used for the extension's legacy reads, which have no row transport scope. */
export function wbSignInOf(principal: HumanAuthPrincipal): WbSignIn {
  return {
    login: principal.previewOwnerId ?? principal.user.id, session: principal.authSessionId ?? null,
    device: principal.deviceTokenId ?? principal.narrowDeviceTokenId ?? null,
  };
}

/**
 * Whoever asks for the rows, by the rights they have at this moment. Refused: a device token that asks for everything (403).
 */
export async function wbReaderOf(app: AppContext, principal: HumanAuthPrincipal, { scope, journal }: { scope: WbScope; journal?: "1" | undefined }, mark?: string): Promise<WbReader> {
  const signIn = wbSignInOf(principal);
  if (scope === "all") {
    if (principal.authMethod !== "session") throw new ForbiddenError("A device token reads the rows with scope=narrow");
    return { mark, signIn, viewer: await wbViewerOf(app, principal), only: null, journal: journal === "1" };
  }
  const viewer = await wbViewerOf(app, principal);
  // The owner beside a chat is one more person who works there.
  return { mark, signIn, viewer: { ...viewer, owner: false, assignedPages: new Set(principal.assignedPageIds) }, only: narrowNeeds(viewer, new Date()) };
}

/** A stream and the copy it extends must agree on the shape of a row at equal revisions. */
export function wbCutOf({ journal }: WbReader): string {
  const wire = wbRuleHash("wire");
  return journal ? `${wire}:journal` : wire;
}

/** The print of what a reader sees and of what kinds. Another one — the rows they hold are not the ones they have now. */
export function wbRightsOf(viewer: WbViewer, kinds: Iterable<WbKindName>): string {
  return createHash("sha256").update(JSON.stringify([packViewer(viewer), [...kinds].sort()])).digest("hex").slice(0, 16);
}
