import {
  CLIENT_ACTIVITY_LOST_MINUTES,
  IN_CONVERSATION_MINUTES,
  type ClientInConversationResponse,
} from "@agency_hub_core/contracts";
import { findPageSummaryByLabel, listRecentPageAuthors } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { requireApiKeyUser, type HumanAuthPrincipal } from "./auth.ts";
import { requireClientGrantedPage } from "./client-switches.ts";
import { inConversationOf } from "./in-conversation-rules.ts";

export { inConversationOf, stillInConversation } from "./in-conversation-rules.ts";

/**
 * Chat Memory week 1 (docs/plans/2026-10-24-chat-memory/plan.md §3): «в
 * разговоре» — who is talking to which fan of the page now
 * (`clientInConversation`).
 *
 * A person is in a conversation with a fan while their newest message to him
 * with an author (client_send_attributions) is under IN_CONVERSATION_MINUTES
 * old — unless their extension closed after it: an install of theirs beat
 * since the message, and none is open now (closed, or silent
 * CLIENT_ACTIVITY_LOST_MINUTES). A person whose extension has never beaten
 * since (an older build) keeps the mark for the full window: nothing says
 * they left.
 *
 * Database only: nothing here asks a platform or queues work. A warning for
 * the chatter, never a block: nobody owns a fan.
 */

export const IN_CONVERSATION_FEATURE = "in-conversation";

export async function readClientInConversation(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string },
): Promise<ClientInConversationResponse> {
  // A cookie session → 403: the read is a client's.
  requireApiKeyUser(principal);
  const page = await requireClientGrantedPage(app, principal, await findPageSummaryByLabel(app.db, input.pageLabel), IN_CONVERSATION_FEATURE);
  const now = new Date();
  const rows = await listRecentPageAuthors(app.db, {
    pageId: page.id,
    now,
    minutes: IN_CONVERSATION_MINUTES,
    lostMinutes: CLIENT_ACTIVITY_LOST_MINUTES,
  });
  return { pageLabel: page.label, fans: inConversationOf(rows, principal.user.id), serverNow: now.toISOString() };
}
