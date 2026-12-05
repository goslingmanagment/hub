import {
  CLIENT_ONLYFANS_POLL_EVERY_SECONDS,
  CLIENT_ONLYFANS_POLL_MAX_PAGES,
  type ClientOnlyfansPollBody,
  type ClientOnlyfansPollResponse,
} from "@agency_hub_core/contracts";
import {
  countActivePageSalesSince,
  hasRefundsCoverageReceipt,
  pageStatementAwaitedSince,
  readOnlyfansFeedPoll,
  recordOnlyfansFeedDeepPass,
  recordOnlyfansFeedPollPass,
  takeOnlyfansFeedPoll,
  upsertCaptureCoverage,
  type Database,
} from "@agency_hub_core/db";
import { CAPTURE_COVERAGE_PLANES } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireApiKeyUser, type HumanAuthPrincipal } from "./auth.ts";
import { requireBoundAccount } from "./client-onlyfans-feed.ts";
import { requireClientFeatureOnLabel, type ClientFeatureRequest } from "./client-switches.ts";
import { REFUNDS_COVERAGE_SCOPES, REVERSALS_LIVE_FROM } from "./payment-reversals.ts";

/**
 * The page's poll of ChatSpace for the OnlyFans feed (`clientOnlyfansPoll`,
 * capability `onlyfans-poll-v1`, the page's `ofPoll`).
 *
 * The owner allowed the extension light reads of ChatSpace (2026-10-31):
 * ChatSpace's own requests at its own pace — the page's notifications of new
 * subscribers and its sales ledger, which its socket does not carry — the
 * first page of each every CLIENT_ONLYFANS_POLL_EVERY_SECONDS, read back to the
 * newest item the hub holds, never retried. ONE poller a page for the whole
 * team: the hub lends the poll to one tab at a time. The agency's always-on
 * ChatSpace tab (the hub user CHATSPACE_SERVER_USERNAME) is the steady poller:
 * while it asked within SERVER_HOLD_MS only it is lent the poll; when it is
 * gone a chatter's tab takes over. What the poll reads goes through the feed
 * (`clientOnlyfansFeed`), which dedups it with every other sighting.
 *
 * Database only: nothing here asks a platform.
 */

/** The agency's always-on ChatSpace tab's hub user (its own task adds the config; this is its default). */
export const CHATSPACE_SERVER_USERNAME = "chatspace-server";
/** While the always-on tab asked this recently, the page's poll is its alone. */
export const SERVER_HOLD_MS = 15 * 60_000;
/** A hand-in this recent that waits for the page's statement is lent its read out of turn (the check waits 10 minutes). */
const AWAITED_WINDOW_MS = 30 * 60_000;

/**
 * The ledger's deep pass (0454, stage 1): every DEEP_LEDGER_EVERY_MS the holder reads the ledger again from its
 * newest row, deep enough for the page's sales of the last DEEP_LEDGER_LOOKBACK_DAYS — a chargeback lands on a row
 * the cursor passed long ago. Only once OFAPI walked the page's chargebacks whole (its receipt): history is OFAPI's.
 * The pass's own pace is ChatSpace's (2 s a page): 25 pages of each list stay inside the grant's two minutes.
 *
 * Stage 2 (the answer's `deep`, the report's `passed.deep`): the holder stops the ledger at the first sale older than
 * `ledgerStopBeforeAt` and reports the oldest sale time it read, which becomes the pass's proven depth
 * (`deep_ledger_floor_at`, and the `chatspace_ledger_deep` receipt's window). An extension that does not say leaves
 * the depth as it was (stage 1).
 */
export const DEEP_LEDGER_EVERY_MS = 6 * 60 * 60_000;
const DEEP_LEDGER_LOOKBACK_DAYS = 45;
const DEEP_LEDGER_MIN_PAGES = 5;
const DEEP_LEDGER_MAX_PAGES = 25;
/** The ledger's rows per page. */
const LEDGER_PAGE_ROWS = 20;

/** How many ledger pages the deep pass reads for this many sales in its window. Pure. */
export function deepLedgerMaxPages(salesInWindow: number): number {
  return Math.min(DEEP_LEDGER_MAX_PAGES, Math.max(DEEP_LEDGER_MIN_PAGES, Math.ceil(salesInWindow / LEDGER_PAGE_ROWS) + 3));
}

/**
 * The depth a holder's report proves (stage 2): the oldest sale time it read back to; null — not said, no row read, or
 * a time after the report itself (no depth). Pure.
 */
export function deepPassFloor(passed: NonNullable<ClientOnlyfansPollBody["passed"]>, now: Date): Date | null {
  const oldest = passed.deep?.ledgerOldestAt;
  if (oldest === undefined || oldest === null) return null;
  const at = new Date(oldest);
  return at.getTime() > now.getTime() ? null : at;
}

/** Back to when the deep pass reads the ledger: its look-back, never before reversals were live money. Pure. */
export function deepLedgerStopBefore(now: Date): Date {
  return new Date(Math.max(now.getTime() - DEEP_LEDGER_LOOKBACK_DAYS * 86_400_000, REVERSALS_LIVE_FROM.getTime()));
}

export async function applyClientOnlyfansPoll(
  app: AppContext,
  request: ClientFeatureRequest,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string; body: ClientOnlyfansPollBody },
): Promise<ClientOnlyfansPollResponse> {
  requireApiKeyUser(principal);
  // The poll feeds the feed: both switches of the page.
  await requireClientFeatureOnLabel(app, request, principal, input.pageLabel, "ofFeed");
  const page = await requireClientFeatureOnLabel(app, request, principal, input.pageLabel, "ofPoll");
  await requireBoundAccount(app, page, input.body);
  const server = principal.user.username === CHATSPACE_SERVER_USERNAME;
  const now = new Date();
  const passed = input.body.passed;
  if (passed !== undefined) {
    // The holder's report of its pass: «Новые» vouch for the page's list by it. Taken only from the holder of a recent
    // grant; it lends nothing, and the answer says when the next poll may be lent.
    await recordOnlyfansFeedPollPass(app.db, { pageId: page.id, userId: principal.user.id, now, holdMs: SERVER_HOLD_MS, passed });
    const floorAt = deepPassFloor(passed, now);
    if (passed.ledger && await recordOnlyfansFeedDeepPass(app.db, { pageId: page.id, userId: principal.user.id, now, holdMs: SERVER_HOLD_MS, floorAt })) {
      await upsertCaptureCoverage(app.db, floorAt === null
        // Fresh as of now; how deep it went an extension that does not say (stage 1) cannot tell: the floor stays as it was.
        ? {
          pageId: page.id,
          platform: "onlyfans",
          plane: CAPTURE_COVERAGE_PLANES.refunds,
          scopeRef: REFUNDS_COVERAGE_SCOPES.chatspaceLedgerDeep,
          status: "sampled",
          acquisitionMode: "forward_only",
          proof: "none",
          oldestCapturedAt: null,
          newestCapturedAt: now,
          reasonCode: "depth_unknown",
        }
        // Stage 2: the pass read the ledger from now back to this sale time. The window is this pass's own (a rolling
        // depth, never the union with an older pass's).
        : {
          pageId: page.id,
          platform: "onlyfans",
          plane: CAPTURE_COVERAGE_PLANES.refunds,
          scopeRef: REFUNDS_COVERAGE_SCOPES.chatspaceLedgerDeep,
          status: "window_captured",
          acquisitionMode: "forward_only",
          proof: "none",
          oldestCapturedAt: floorAt,
          newestCapturedAt: now,
          replaceWindowBounds: true,
          reasonCode: "deep_pass",
        });
    }
  }
  // The board «Отчёт» asks a waiting page's statement at once (the extension's `report.statement`): one read a hand-in.
  const awaitedSince = passed !== undefined ? null : await pageStatementAwaitedSince(app.db, { pageLabel: page.label, since: new Date(now.getTime() - AWAITED_WINDOW_MS) });
  const deepAllowed = passed === undefined && awaitedSince === null
    && await hasRefundsCoverageReceipt(app.db, { pageId: page.id, platform: "onlyfans", scopeRef: REFUNDS_COVERAGE_SCOPES.ofapiChargebacks });
  const lease = await app.db.transaction(async (tx) => passed !== undefined ? readOnlyfansFeedPoll(tx as unknown as Database, page.id, now) : takeOnlyfansFeedPoll(tx as unknown as Database, {
    pageId: page.id,
    userId: principal.user.id,
    server,
    now,
    everyMs: CLIENT_ONLYFANS_POLL_EVERY_SECONDS * 1000,
    serverHoldMs: SERVER_HOLD_MS,
    awaitedSince,
    deepEveryMs: deepAllowed ? DEEP_LEDGER_EVERY_MS : null,
  }));
  const stopBefore = deepLedgerStopBefore(now);
  const maxPages = lease.deep
    ? deepLedgerMaxPages(await countActivePageSalesSince(app.db, { pageId: page.id, since: stopBefore }))
    : CLIENT_ONLYFANS_POLL_MAX_PAGES;
  return {
    pageLabel: page.label,
    granted: lease.granted,
    holder: lease.holder,
    nextAt: lease.nextAt.toISOString(),
    cursors: lease.cursors,
    // An extension that does not read `deep` reads both lists to `maxPages` (stage 1); one that does stops the ledger
    // at `ledgerStopBeforeAt` and reports how deep it went.
    maxPages,
    ...(lease.deep ? { deep: { ledgerStopBeforeAt: stopBefore.toISOString(), ledgerMaxPages: maxPages } } : {}),
    serverNow: now.toISOString(),
  };
}
