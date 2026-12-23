import { createHash } from "node:crypto";

import {
  CLIENT_MESSAGE_AUTHORS_MAX,
  CLIENT_SEND_ATTRIBUTION_MAX_AGE_DAYS,
  CLIENT_SEND_ATTRIBUTION_MAX_AHEAD_MS,
  type ClientMessageAuthorsResponse,
  type ClientSendAttributionOutcome,
  type ClientSendAttributionSource,
  type ClientSendAttributionsBody,
  type ClientSendAttributionsResponse,
} from "@agency_hub_core/contracts";
import {
  CLIENT_SEND_ATTRIBUTION_STORED_COMPOSED_WITH,
  SALE_FACTS_FIX_FROM_ISO,
  findPageSummaryByLabel,
  insertObservation,
  listClientMessageAuthors,
  namesHowWritten,
  recordClientSendAttributions,
  refineFanQueueSendActs,
  type ClientSendAttributionFactInput,
  type ClientSendAttributionStoredComposedWith,
  type Database,
} from "@agency_hub_core/db";
import type { Platform } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireApiKeyUser, type HumanAuthPrincipal } from "./auth.ts";
import { requireClientGrantedPage, type ClientFeatureRequest } from "./client-switches.ts";
import { BadRequestError, ClientFeatureDisabledError } from "./errors.ts";
import { fanQueueActOfSend } from "./fan-queue-rules.ts";
import { countOwnSendsInFanQueues } from "./fan-queues.ts";
import { clientCaptureProducer } from "./ingest-observations.ts";
import { stampOnlyParseVersion } from "./canonicalize/index.ts";

/**
 * Who sent each outgoing message (`clientSendAttributions`, capability
 * `send-attribution-v1`).
 *
 * The old OnlyFans desktop sent through the hub's OFAPI commands, so the hub
 * knew the chatter of every send (`ofapi_commands.chatter_user_id`). On
 * OnlyMonster ChatSpace the person presses the page's own Send; the chat
 * extension observes that send, and once the page's own response to exactly
 * that send named the platform's message id, reports it here. The table is the
 * record (0286): one row per message of a page, first report wins.
 *
 * HOW IT WAS WRITTEN MAY COME LATER, ONCE. The extension reports a send the
 * moment the page's receipt names it, as `unknown`; when the person's own
 * action with that message is seen, the same person's second fact names the
 * button and whether its text was edited. The row takes these two fields from
 * it once (`recorded`, `enriched`), and never the person, the time, the price
 * or the media. The queue the send closed then says the button too.
 *
 * WHO MAY REPORT. The route is a client's: a device token (a cookie session is
 * 403), for a page that is an active page granted to the caller (else 409
 * `client_feature_disabled` / `not_granted`, the same answer for a page that
 * does not exist). The person is the token's user, never a field of the body.
 * Like `registerNativeSend`, nothing else refuses it: the send already
 * happened, so no owner switch, flag or minimum version stands between it and
 * its record.
 *
 * WHICH CLIENTS A PLATFORM TAKES. One table (CLIENT_SEND_ATTRIBUTION_ADMISSIONS),
 * so the handler holds no platform branch: OnlyFans takes the extension on
 * ChatSpace, Fansly the extension on fansly.com. A source the page's platform
 * does not take is 409 `client_feature_disabled` / `platform_unsupported`. A
 * source whose chats have ids of their own (Fansly's group) names the chat of
 * every fact; elsewhere the chat is the fan and none is stored.
 *
 * JOURNAL FIRST (Chat Memory week 1). Every fact the body carries — taken or
 * out of range, first report or a conflict — is one `observations` row of kind
 * SEND_ATTRIBUTION_OBSERVATION_KIND under the reporting person, before its
 * row and in the same transaction. The row names its journal entry. A fact
 * that says how the text was written has a key of its own, so it is journaled
 * beside the `unknown` one of the same message, not taken for its repeat.
 *
 * Database only: nothing here asks a platform or queues work. No text of a
 * message is read or stored.
 */

/** How a refusal names the route: it has no owner flag of its own. */
export const SEND_ATTRIBUTION_FEATURE = "send-attribution-v1";
/** The read back (`clientMessageAuthors`): the same grant, no owner flag either. */
export const MESSAGE_AUTHORS_FEATURE = "message-authors-v1";

export const CLIENT_SEND_ATTRIBUTION_ADMISSIONS: Readonly<Partial<Record<Platform, readonly ClientSendAttributionSource[]>>> = {
  onlyfans: ["chatspace-extension"],
  fansly: ["fansly-extension"],
};

/** The sources whose facts name their chat (`conversationRef`): Fansly's chats have ids of their own. */
export const CLIENT_SEND_ATTRIBUTION_CHAT_SOURCES: ReadonlySet<ClientSendAttributionSource> = new Set(["fansly-extension"]);

/** The capture journal's kind of one reported fact. */
export const SEND_ATTRIBUTION_OBSERVATION_KIND = "client.send_attribution.v1";

/** How the text was written, as the table stores it: null when the client does not say, `unknown` for a value the hub does not know. Pure. */
export function storedComposedWith(value: string | undefined): ClientSendAttributionStoredComposedWith | null {
  if (value === undefined) return null;
  return (CLIENT_SEND_ATTRIBUTION_STORED_COMPOSED_WITH as readonly string[]).includes(value)
    ? (value as ClientSendAttributionStoredComposedWith)
    : "unknown";
}

/** The source as the table stores it, when the page's platform takes it; null otherwise. Pure. */
export function admitClientSendAttributionSource(platform: Platform, source: string): ClientSendAttributionSource | null {
  const admitted = CLIENT_SEND_ATTRIBUTION_ADMISSIONS[platform] ?? [];
  return (admitted as readonly string[]).includes(source) ? (source as ClientSendAttributionSource) : null;
}

/** A readable `x-client-version` (`chat-extension/0.2.6`), else null: it is kept beside the row, never trusted. */
export function clientVersionOf(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === "string" && /^[A-Za-z0-9._+/-]{1,64}$/.test(value) ? value : null;
}

/** Whether a fact's `observedAt` is inside what the hub takes at `now`. Pure. */
export function sendAttributionObservedInRange(observedAt: Date, now: Date): boolean {
  const at = observedAt.getTime();
  return at <= now.getTime() + CLIENT_SEND_ATTRIBUTION_MAX_AHEAD_MS
    && at >= now.getTime() - CLIENT_SEND_ATTRIBUTION_MAX_AGE_DAYS * 24 * 60 * 60_000;
}

/**
 * The time a stored send carries: from the cut of the fixed sale facts (`SALE_FACTS_FIX_FROM`) never ahead of the hub's
 * `now` (a clock that runs fast would move a send past the sale it came before); before it the client's own, as the old
 * rule read it. The journal (`observations`) keeps the client's own clock either way. Pure.
 */
export function storedObservedAt(observedAt: Date, now: Date): Date {
  if (now.getTime() < Date.parse(SALE_FACTS_FIX_FROM_ISO)) return observedAt;
  return new Date(Math.min(observedAt.getTime(), now.getTime()));
}

/** The journal's key of a fact: one for the send itself, one for the fact that says how its text was written. Pure. */
export function sendAttributionJournalKey(input: { userId: number; pageId: number; fact: { platformMessageId: string; composedWith?: string | undefined } }): string {
  const key = `${input.userId}:send_attribution:${input.pageId}:${input.fact.platformMessageId}`;
  return namesHowWritten(storedComposedWith(input.fact.composedWith)) ? `${key}:written` : key;
}

export async function applyClientSendAttributions(
  app: AppContext,
  request: ClientFeatureRequest,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string; body: ClientSendAttributionsBody },
): Promise<ClientSendAttributionsResponse> {
  // A cookie session → 403: the route is a client's, not the dashboard's.
  requireApiKeyUser(principal);
  const page = await requireClientGrantedPage(
    app,
    principal,
    await findPageSummaryByLabel(app.db, input.pageLabel),
    SEND_ATTRIBUTION_FEATURE,
  );
  const source = admitClientSendAttributionSource(page.platform, input.body.source);
  if (source === null) {
    throw new ClientFeatureDisabledError(SEND_ATTRIBUTION_FEATURE, "platform_unsupported");
  }

  // Every fact is read before anything is written: a report with a time that is not a time, or a chat
  // missing where the source's chats have ids, is 400 as a whole.
  const namesChat = CLIENT_SEND_ATTRIBUTION_CHAT_SOURCES.has(source);
  const observed = input.body.facts.map((fact, index) => {
    const at = new Date(fact.observedAt);
    if (Number.isNaN(at.getTime())) {
      throw new BadRequestError(`facts[${index}].observedAt is not a time`);
    }
    if (namesChat && fact.conversationRef === undefined) {
      throw new BadRequestError(`facts[${index}].conversationRef is required from ${source}`);
    }
    return at;
  });

  const clientVersion = clientVersionOf(request.headers["x-client-version"]);
  const producer = clientCaptureProducer(principal, clientVersion);
  const now = new Date();

  const taken: ClientSendAttributionFactInput[] = [];
  const recorded = await app.db.transaction(async (transaction) => {
    const tx = transaction as unknown as Database;
    for (const [index, fact] of input.body.facts.entries()) {
      const observedAt = observed[index]!;
      const payload = { pageLabel: page.label, source, fact };
      const journaled = await insertObservation(tx, {
        source: "client_capture",
        producer,
        platform: page.platform,
        accountId: page.id,
        kind: SEND_ATTRIBUTION_OBSERVATION_KIND,
        parseVersion: stampOnlyParseVersion("client_capture", SEND_ATTRIBUTION_OBSERVATION_KIND),
        payload,
        payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest(),
        idempotencyKey: sendAttributionJournalKey({ userId: principal.user.id, pageId: page.id, fact }),
        observedAt,
        actorPrincipalId: principal.user.id,
      });
      if (!sendAttributionObservedInRange(observedAt, now)) continue;
      taken.push({
        platformMessageId: fact.platformMessageId,
        fanRef: fact.fanRef,
        conversationRef: namesChat ? fact.conversationRef! : null,
        observedAt: storedObservedAt(observedAt, now),
        priced: fact.priced,
        withMedia: fact.withMedia,
        composedWith: storedComposedWith(fact.composedWith),
        edited: fact.edited ?? null,
        observationId: journaled.observationId,
      });
    }
    return recordClientSendAttributions(tx, {
      platform: page.platform,
      pageId: page.id,
      userId: principal.user.id,
      source,
      clientVersion,
      facts: taken,
    });
  });

  let next = 0;
  const results = input.body.facts.map((fact, index): { platformMessageId: string; outcome: ClientSendAttributionOutcome; enriched?: true } => {
    if (!sendAttributionObservedInRange(observed[index]!, now)) {
      return { platformMessageId: fact.platformMessageId, outcome: "out_of_range" };
    }
    const result = recorded[next];
    next += 1;
    return { platformMessageId: fact.platformMessageId, outcome: result!.outcome, ...(result!.enriched ? { enriched: true as const } : {}) };
  });

  // A fan of a queue the person works: the send is the queue's work. After the record: it never costs the record itself.
  // A fact that only says how an earlier send was written is no new send: it corrects what the queue's row says of it.
  const sends = taken.flatMap((fact, index) => {
    const result = recorded[index]!;
    return result.outcome !== "recorded" ? [] : [{
      enriched: result.enriched, fanRef: fact.fanRef, observedAt: fact.observedAt, composedWith: result.composedWith, observationId: result.observationId,
    }];
  });
  await (async () => {
    await countOwnSendsInFanQueues(app.db, {
      page: { id: page.id, platform: page.platform },
      userId: principal.user.id,
      now,
      sends: sends.filter((send) => !send.enriched),
    });
    await refineFanQueueSendActs(app.db, {
      pageId: page.id,
      userId: principal.user.id,
      now,
      acts: sends.filter((send) => send.enriched).map((send) => ({ fanRef: send.fanRef, observationId: send.observationId, act: fanQueueActOfSend(send.composedWith) })),
    });
  })().catch((error: unknown) => {
    app.logger?.warn({ pageId: page.id, userId: principal.user.id, error: error instanceof Error ? error.message : String(error) }, "own sends not counted in fan queues");
  });

  const conflicts = results.filter((result) => result.outcome === "conflict").length;
  const outOfRange = results.filter((result) => result.outcome === "out_of_range").length;
  if (conflicts > 0 || outOfRange > 0) {
    // One line per report, counts only: a conflict is a message another person (or another fan) claimed first.
    app.logger?.warn(
      { pageId: page.id, userId: principal.user.id, facts: results.length, conflicts, outOfRange },
      "send attributions not recorded: claimed first by another report, or observed out of range",
    );
  }

  return { pageLabel: page.label, results, serverNow: now.toISOString() };
}

/**
 * Who sent each outgoing message of one fan's chat (`clientMessageAuthors`, `message-authors-v1`): the rows above read
 * back for the chat extension, which shows the author beside each message's time. The same grant as the report (a
 * device token, a page granted to the caller); no owner switch. Database only; no text of a message.
 */
export async function readClientMessageAuthors(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string; fanRef: string },
): Promise<ClientMessageAuthorsResponse> {
  // A cookie session → 403: the read is a client's.
  requireApiKeyUser(principal);
  const page = await requireClientGrantedPage(app, principal, await findPageSummaryByLabel(app.db, input.pageLabel), MESSAGE_AUTHORS_FEATURE);
  const rows = await listClientMessageAuthors(app.db, { pageId: page.id, fanRef: input.fanRef, limit: CLIENT_MESSAGE_AUTHORS_MAX });
  return {
    pageLabel: page.label,
    fanRef: input.fanRef,
    messages: rows.map((row) => ({
      platformMessageId: row.platformMessageId,
      userId: row.userId,
      name: row.username,
      isMe: row.userId === principal.user.id,
      composedWith: row.composedWith,
      edited: row.edited,
      at: row.observedAt.toISOString(),
    })),
    serverNow: new Date().toISOString(),
  };
}
