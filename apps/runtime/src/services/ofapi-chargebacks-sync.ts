// Chargebacks via OFAPI — the reconcile walks GET /{account}/chargebacks
// (vendored spec; the shape verified on the first live call) twice a day.
//
// Since 0454 it writes no row of its own shape: every chargeback goes through
// the one reversal writer (services/payment-reversals.ts `recordReversal`). It
// writes beside the page's own transactions writer — `ofapi` or, since the
// cutoff, `chatspace` — on the pages switched on in `ofapiReversalPages`
// (REVERSAL_CONTRIBUTORS), and only the negative row of a sale it matches for
// sure (`matchChargebackSale`): by the payment's own id, by the ChatSpace
// ledger's claim of it, by the exact second, or by the socket's ten-minute
// window — only when exactly one sale fits; two that fit are an ambiguous
// event, never a guess. A sale held and retired by OnlyFans is a chargeback of
// money never counted. The payment's own date is never the chargeback's.
// A complete walk leaves its receipt in capture_coverage (`refunds` /
// `ofapi_chargebacks`): the first walk reads the whole history, every later one
// the last 90 days. `reversals backfill` runs the same walk quietly.

import {
  customOrderIdOfSale,
  findPageByLabel,
  findPaymentReversalFor,
  findReversalSaleByFeedClaim,
  getReversalSaleRow,
  hasRefundsCoverageReceipt,
  listOfapiMappedPages,
  listReversalSaleCandidates,
  rebuildRevenueRollups,
  rebuildSpenderProjections,
  upsertCaptureCoverage,
  upsertFanPages,
  upsertFans,
  withOfapiSpendTransactionPageLock,
  type Database,
  type PaymentReversalMatchTier,
  type ReversalSaleRow,
} from "@agency_hub_core/db";
import { CAPTURE_COVERAGE_PLANES } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { resolveOfapiListNextOffset } from "./ofapi-list-pagination.ts";
import { asRecord, idToString, parseOfapiDollarMills, parseOfapiVendorDate } from "./ofapi-payloads.ts";
import { OfapiApiError, type OfapiListPage, type OfapiRequestContext } from "./ofapi.ts";
import { resolveEgress } from "./egress/resolver.ts";
import {
  notifyOfapiGlobalIncident,
  resolveOfapiGlobalIncident,
  resolveWrongTransactionsWriterIncident,
} from "./notification-incidents.ts";
import { ofapiAuthStatusNeedsAction } from "./ofapi-account-health.ts";
import {
  CRON_SWEEP_WORK_OPTIONS,
  ensureQueueCreated,
  type QueueCreationClient,
  type SyncQueueLifecycleClient,
} from "./sync-queue.ts";
import { createOfapiRestGuard } from "./ofapi-rest-guard.ts";
import { buildNormalizedSyncError } from "./sync/errors.ts";
import { persistRawPayload, retentionDate } from "./sync/shared.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { kindsAgree, type FeedMoneyKind } from "./client-onlyfans-feed-money.ts";
import { wakePaymentReversalAlerts } from "./payment-reversal-alerts.ts";
import {
  decideReversalState,
  recordReversal,
  REFUNDS_COVERAGE_SCOPES,
  REVERSALS_LIVE_FROM,
  saleCounts,
  type ReversalResolveReason,
} from "./payment-reversals.ts";
import {
  assertPageReversalContributor,
  reversalPageLabels,
  WrongTransactionsWriterError,
} from "./transactions-writer-gate.ts";

export const OFAPI_CHARGEBACKS_RECONCILE_QUEUE = "ofapi.chargebacks.reconcile";

// A failed fleet pass is already durable and operator-visible through the
// global incident. Retrying the pg-boss job would repeat every healthy page's
// vendor walk, so this queue deliberately gets one attempt only.
const OFAPI_CHARGEBACKS_QUEUE_OPTIONS = {
  policy: "exclusive",
  retryLimit: 0,
} as const;

const CHARGEBACKS_PAGE_LIMIT = 100;
// Trailing reconcile window once a page has chargeback rows: chargebacks
// surface within weeks of the payment, and the upserts make overlap free. The
// window is also the catch-up: the first good run after up to 90 days of
// failed or truncated runs re-reads the whole gap once. A page with NO
// chargeback rows yet walks the full history (first enable); that first walk
// is all-or-nothing — see the truncation guard in reconcilePage.
const CHARGEBACKS_LOOKBACK_DAYS = 90;
// Per-page request cap per run — a safety backstop over the offset walk.
const CHARGEBACKS_MAX_PAGES_PER_RUN = 20;
// The FIRST walk is all-or-nothing (see the truncation guard), so its cap
// must sit far beyond any real history: 200 pages = 20k chargebacks. A page
// that truly exceeds this can never complete its first walk (no cross-run
// cursor) — that state logs at warn as full_history_walk_truncated.
const CHARGEBACKS_FIRST_WALK_MAX_PAGES = 200;
// Every page the vendor answered is journaled before the reconcile reads a row
// from it, refused bodies included: for a month from 2026-09-08 the client
// refused every page and not one body was kept to show why.
const CHARGEBACKS_JOURNAL_MAPPER_VERSION = "ofapi-chargebacks-v1";

type ChargebacksRequest = {
  limit: number;
  offset: number;
  startDate: string | null;
  endDate: string | null;
};

const CHARGEBACKS_JOURNAL_ACTION = "journal chargebacks page";

/** A failed journal insert, reduced to its sanitized summary. The driver's
 * error carries the INSERT's bound values — the whole vendor body, fans and
 * payments — in its message, cause and stack, so it never reaches a log, the
 * page result or the incident text; only this does. */
function chargebacksJournalFailure(error: unknown) {
  return buildNormalizedSyncError(error, {
    endpoint: "ofapi_chargebacks",
    action: CHARGEBACKS_JOURNAL_ACTION,
  });
}

/** Journals one vendor page; its observation id (the receipt's proof), or null. */
async function journalChargebacksPage(
  app: AppContext,
  input: { pageId: number; ofapiAccountId: string; request: ChargebacksRequest; body: unknown },
): Promise<number | null> {
  const persisted = await persistRawPayload(app.db, {
    platformAccountId: input.pageId,
    endpoint: "ofapi_chargebacks",
    requestParams: { ...input.request, path: "/:accountId/chargebacks" },
    // The vendor body as parsed from the wire, before the client mapped it,
    // with the request that produced it: a page names neither its account,
    // its window nor its offset.
    responsePayload: { ofapiAccountId: input.ofapiAccountId, ...input.request, body: input.body },
    mapperVersion: CHARGEBACKS_JOURNAL_MAPPER_VERSION,
    payloadKind: "mapping_critical",
    retainUntil: retentionDate(),
  }, { action: CHARGEBACKS_JOURNAL_ACTION, platform: "onlyfans" });
  return persisted.observationId ?? null;
}

function formatOfapiDate(date: Date) {
  return date.toISOString().slice(0, 19).replace("T", " ");
}


/** One chargeback as the vendor gave it; amounts are magnitudes. */
export interface NormalizedChargeback {
  /** The chargeback's own id. */
  itemId: string | null;
  /** The payment it reverses: OnlyFans' id, as the page's transactions name it. */
  paymentId: string;
  /** When the chargeback happened (`item.createdAt`); null when the vendor did not say — never the payment's date. */
  chargebackAt: Date | null;
  /** When the payment was made (`payment.createdAt`). */
  paymentAt: Date | null;
  fanPlatformUserId: string;
  paymentType: string | null;
  rawStatus: string;
  grossMills: bigint;
  netMills: bigint;
  platformFeeMills: bigint | null;
  vatAmountMills: bigint | null;
  taxAmountMills: bigint | null;
}

const magnitude = (value: bigint | null): bigint | null => (value === null ? null : value < 0n ? -value : value);

/** Pure. */
export function normalizeChargeback(item: Record<string, unknown>):
  | { status: "ok"; row: NormalizedChargeback }
  | { status: "skipped"; reason: string }
{
  const payment = asRecord(item.payment);
  if (!payment) {
    return { status: "skipped", reason: "missing_payment" };
  }
  const paymentId = idToString(payment.id);
  if (!paymentId) {
    return { status: "skipped", reason: "missing_payment_id" };
  }
  const fanPlatformUserId = idToString(asRecord(payment.user)?.id);
  if (!fanPlatformUserId) {
    return { status: "skipped", reason: "missing_fan_id" };
  }
  // The money is USD and says so: a body without a currency is not guessed into one.
  const currency = typeof payment.currency === "string" ? payment.currency.trim().toUpperCase() : null;
  if (currency === null) {
    return { status: "skipped", reason: "missing_currency" };
  }
  if (currency !== "USD") {
    return { status: "skipped", reason: "unsupported_currency" };
  }
  const grossMills = magnitude(parseOfapiDollarMills(payment.amount));
  if (grossMills === null) {
    return { status: "skipped", reason: "missing_gross_amount" };
  }
  const netMills = magnitude(parseOfapiDollarMills(payment.net));
  if (netMills === null) {
    return { status: "skipped", reason: "missing_net_amount" };
  }
  return {
    status: "ok",
    row: {
      itemId: idToString(item.id),
      paymentId,
      chargebackAt: parseOfapiVendorDate(item.createdAt),
      paymentAt: parseOfapiVendorDate(payment.createdAt),
      fanPlatformUserId,
      paymentType: typeof item.paymentType === "string" && item.paymentType.trim() !== "" ? item.paymentType.trim() : null,
      rawStatus: typeof payment.status === "string" && payment.status.trim().length > 0
        ? payment.status.trim()
        : "chargeback",
      grossMills,
      netMills,
      platformFeeMills: magnitude(parseOfapiDollarMills(payment.fee)),
      vatAmountMills: magnitude(parseOfapiDollarMills(payment.vatAmount)),
      taxAmountMills: magnitude(parseOfapiDollarMills(payment.taxAmount)),
    },
  };
}

/** What the vendor's `paymentType` names, as a sale's kind. Pure. */
export function ofapiPaymentKind(paymentType: string | null): FeedMoneyKind {
  const type = (paymentType ?? "").toLowerCase();
  if (type.startsWith("tip")) return "tip";
  if (type.startsWith("message")) return "message_purchase";
  if (type.startsWith("post")) return "post_purchase";
  if (type.startsWith("subscri")) return "subscription";
  if (type.startsWith("stream")) return "stream_tip";
  return "other";
}

/** How close the net of an exact-second match must be (mills): OnlyFans rounds a fee here and there. */
const EXACT_SECOND_NET_TOLERANCE_MILLS = 10n;
const EXACT_SECOND_MS = 2_000;
const WS_WINDOW_MS = 10 * 60_000;

export interface ChargebackMatch {
  sale: ReversalSaleRow | null;
  tier: PaymentReversalMatchTier;
  /** Why it is not money when it is not. */
  reason: ReversalResolveReason;
  notCountedState: "sale_not_counted" | "unresolved";
}

/**
 * The sale a chargeback reverses, deterministically: the event's own sale (`provider_event_ref`), the payment's id,
 * the ChatSpace ledger's claim of it, the exact second, the socket's window — each tier only when exactly one sale
 * fits among ALL that do (an already charged-back one included); two are ambiguous. Then a sale OnlyFans held and
 * retired (money never counted), else none. Read-only.
 */
export async function matchChargebackSale(
  db: Database,
  input: { pageId: number; fanId: number | null; chargeback: NormalizedChargeback },
): Promise<ChargebackMatch> {
  const cb = input.chargeback;
  const kind = ofapiPaymentKind(cb.paymentType);
  const of = (sale: ReversalSaleRow | null, tier: PaymentReversalMatchTier): ChargebackMatch => ({
    sale,
    tier,
    reason: sale === null ? "no_sale_row" : sale.isActive ? "sale_not_settled" : "sale_retired",
    notCountedState: "sale_not_counted",
  });
  const ambiguous: ChargebackMatch = { sale: null, tier: "none", reason: "ambiguous_sale", notCountedState: "unresolved" };

  const event = await findPaymentReversalFor(db, { pageId: input.pageId, platform: "onlyfans", providerEventRef: cb.paymentId });
  if (event?.originalTransactionRowId !== null && event?.originalTransactionRowId !== undefined) {
    const sale = await getReversalSaleRow(db, { pageId: input.pageId, rowId: event.originalTransactionRowId });
    if (sale !== null) return of(sale, event.matchTier ?? "exact_id");
  }
  const byId = await getReversalSaleRow(db, { pageId: input.pageId, transactionId: cb.paymentId });
  if (byId !== null) return of(byId, "exact_id");
  const byClaim = await findReversalSaleByFeedClaim(db, { pageId: input.pageId, feedKey: `ledger:${cb.paymentId}` });
  if (byClaim !== null) return of(byClaim, "ledger_claim");
  if (cb.paymentAt === null) return { sale: null, tier: "none", reason: "no_sale_row", notCountedState: "unresolved" };

  const near = async (windowMs: number, sources?: readonly string[]) => listReversalSaleCandidates(db, {
    pageId: input.pageId,
    fanId: input.fanId,
    fanRef: cb.fanPlatformUserId,
    grossMills: cb.grossMills,
    from: new Date(cb.paymentAt!.getTime() - windowMs),
    to: new Date(cb.paymentAt!.getTime() + windowMs),
    ...(sources === undefined ? {} : { sources }),
  });
  const exact = (await near(EXACT_SECOND_MS)).filter((sale) => saleCounts(sale)
    && kindsAgree(kind, sale.canonicalType)
    && (sale.creatorNetAmountMills > cb.netMills ? sale.creatorNetAmountMills - cb.netMills : cb.netMills - sale.creatorNetAmountMills) <= EXACT_SECOND_NET_TOLERANCE_MILLS);
  if (exact.length >= 2) return ambiguous;
  if (exact.length === 1) return of(exact[0]!, "exact_second");

  const windowed = await near(WS_WINDOW_MS);
  const socket = windowed.filter((sale) => (sale.source === "chatspace:ws" || sale.source === "chatspace:ledger")
    && saleCounts(sale) && kindsAgree(kind, sale.canonicalType));
  if (socket.length >= 2) return ambiguous;
  if (socket.length === 1) return of(socket[0]!, "ws_window");

  const held = windowed.filter((sale) => !saleCounts(sale) && kindsAgree(kind, sale.canonicalType)
    && (sale.inactiveReason === "missing_from_sync_window" || (sale.isActive && sale.settledState === "pending")));
  if (held.length >= 2) return ambiguous;
  if (held.length === 1) return { sale: held[0]!, tier: "retired_hold", reason: "sale_retired", notCountedState: "sale_not_counted" };
  return { sale: null, tier: "none", reason: "no_sale_row", notCountedState: "unresolved" };
}

/** How a walk's chargebacks would land, counted for the owner (`reversals backfill --dry-run`) and the log. */
export interface ChargebacksPlanSummary {
  items: number;
  linked: number;
  saleNotCounted: number;
  unresolved: number;
  ambiguous: number;
  /** History the vendor gave no chargeback date for: recorded, never money. */
  missingPlatformDate: number;
  /** Chargebacks without the vendor's own date at all. */
  withoutChargebackDate: number;
  historical: number;
  alreadyRecorded: number;
  byTier: Record<string, number>;
  linkedGrossMills: string;
  linkedNetMills: string;
}

function emptySummary(): ChargebacksPlanSummary {
  return {
    items: 0, linked: 0, saleNotCounted: 0, unresolved: 0, ambiguous: 0, missingPlatformDate: 0, withoutChargebackDate: 0,
    historical: 0, alreadyRecorded: 0, byTier: {}, linkedGrossMills: "0", linkedNetMills: "0",
  };
}

export type OfapiChargebacksMode =
  /** The twice-daily reconcile: live events, Telegram alerts. */
  | "live"
  /** `reversals backfill --execute`: the same walk, recorded quietly as history; it leaves the receipt. */
  | "backfill"
  /** `reversals backfill --dry-run`: the walk and the plan, nothing written but the journal. */
  | "dry_run";

export interface OfapiChargebacksPageResult {
  pageLabel: string;
  status: "written" | "blocked" | "skipped" | "failed";
  reason: string | null;
  apiPages: number;
  rawRows: number;
  writtenRows: number;
  skippedReasons: Record<string, number>;
  summary?: ChargebacksPlanSummary;
}

async function reconcilePage(
  app: AppContext,
  input: {
    pageId: number;
    pageLabel: string;
    ofapiAccountId: string;
    ofapiAuthStatus: string | null;
    guard: ReturnType<typeof createOfapiRestGuard>;
    mode: OfapiChargebacksMode;
    /** The pages switched on (`ofapiReversalPages`); null: the backfill, which runs before the switch. */
    enabledLabels: ReadonlySet<string> | null;
  },
): Promise<OfapiChargebacksPageResult> {
  const result = (status: OfapiChargebacksPageResult["status"], reason: string | null, extra?: Partial<OfapiChargebacksPageResult>): OfapiChargebacksPageResult => ({
    pageLabel: input.pageLabel,
    status,
    reason,
    apiPages: 0,
    rawRows: 0,
    writtenRows: 0,
    skippedReasons: {},
    ...extra,
  });

  // The single-writer exception (REVERSAL_CONTRIBUTORS): OFAPI writes chargebacks beside the page's `ofapi` or
  // `chatspace` writer, on a page switched on; an unassigned page is a defect (incident, blocked).
  let contribution: Awaited<ReturnType<typeof assertPageReversalContributor>>;
  try {
    contribution = await assertPageReversalContributor(app, {
      platformAccountId: input.pageId,
      attemptedWriter: "ofapi",
      enabledLabels: input.enabledLabels,
    });
  } catch (error) {
    if (error instanceof WrongTransactionsWriterError) return result("blocked", "wrong_transactions_writer");
    throw error;
  }
  if (!contribution.allowed) {
    if (contribution.reason.startsWith("writer_")) {
      // Another writer's page entirely: the writer-conflict latch an earlier run raised there closes.
      await resolveWrongTransactionsWriterIncident(app, {
        platformAccountId: input.pageId,
        pageLabel: input.pageLabel,
        platform: "onlyfans",
        standingDownWriter: "ofapi",
      });
    }
    return result("skipped", contribution.reason);
  }

  if (!app.ofapi?.listChargebacks) {
    return result("skipped", "ofapi_client_not_configured");
  }
  // A session that needs the owner's action answers nothing; its own ofapi_auth latch already says so.
  if (ofapiAuthStatusNeedsAction(input.ofapiAuthStatus)) {
    return result("skipped", "page_auth_dead");
  }
  const stored = await findPageByLabel(app.db, input.pageLabel);
  if (!stored) {
    return result("skipped", "page_not_found");
  }

  const now = new Date();
  const receipt = await hasRefundsCoverageReceipt(app.db, { pageId: input.pageId, platform: "onlyfans", scopeRef: REFUNDS_COVERAGE_SCOPES.ofapiChargebacks });
  // No receipt yet, or a backfill: the whole history; else the last 90 days, which re-covers any failed runs since.
  const startDate = receipt && input.mode === "live"
    ? formatOfapiDate(new Date(now.getTime() - CHARGEBACKS_LOOKBACK_DAYS * 24 * 60 * 60 * 1000))
    : undefined;
  // The vendor now rejects a lower-bounded range without end_date. The full-history walk sends neither boundary;
  // trailing walks send the pair from one captured clock instant.
  const endDate = startDate === undefined ? undefined : formatOfapiDate(now);

  const egress = await resolveEgress(app, { kind: "vendor", vendor: "ofapi" });
  const requestContext: OfapiRequestContext = {
    pageId: input.pageId,
    dispatcher: egress.dispatcher,
    egressKey: egress.egressKey,
    creditBudgetScope: "backfill",
  };

  // Keyed by payment id: a chargeback that shifts across an offset
  // boundary mid-walk is read twice but written and counted once.
  const normalized = new Map<string, NormalizedChargeback>();
  let proofObservationId: number | null = null;
  const skippedReasons: Record<string, number> = {};
  let apiPages = 0;
  let rawRows = 0;
  let blockedReason: string | null = null;
  let walkComplete = false;
  // First walk (no startDate) must be able to COMPLETE in one run or its
  // all-or-nothing guard discards it; trailing runs keep the tight backstop.
  const maxPages = startDate === undefined
    ? CHARGEBACKS_FIRST_WALK_MAX_PAGES
    : CHARGEBACKS_MAX_PAGES_PER_RUN;

  const journalScope = { pageId: input.pageId, ofapiAccountId: input.ofapiAccountId };

  try {
    for (let offset = 0; apiPages < maxPages;) {
      const block = await input.guard.resolveBlock();
      if (block !== null) {
        blockedReason = block;
        break;
      }
      const request: ChargebacksRequest = {
        limit: CHARGEBACKS_PAGE_LIMIT,
        offset,
        startDate: startDate ?? null,
        endDate: endDate ?? null,
      };
      let page: OfapiListPage;
      try {
        page = await app.ofapi.listChargebacks(requestContext, input.ofapiAccountId, {
          limit: CHARGEBACKS_PAGE_LIMIT,
          offset,
          ...(startDate === undefined ? {} : { startDate }),
          ...(endDate === undefined ? {} : { endDate }),
        });
      } catch (error) {
        if (error instanceof OfapiApiError && error.refusedListBody !== undefined) {
          // The refusal stays the page's failure; a journal that cannot be
          // written here is logged, never swapped in for it.
          try {
            await journalChargebacksPage(app, { ...journalScope, request, body: error.refusedListBody });
          } catch (journalError) {
            app.logger.warn({ pageId: input.pageId, journalFailure: chargebacksJournalFailure(journalError).error },
              "OFAPI chargebacks: could not journal the refused page");
          }
        }
        throw error;
      }
      // Journal first, settle the credits in `finally`: a body the vendor
      // delivered is kept even when the settlement then fails (which still
      // stops the reconcile), and a page that cannot be journaled still
      // settles what it cost before it fails the reconcile.
      try {
        if (page.rawBody === undefined) {
          throw new Error("OFAPI chargebacks page arrived without its vendor body to journal");
        }
        // Loud: a page that cannot be journaled fails the page's reconcile —
        // with a fresh error that holds only the sanitized summary (no cause).
        try {
          proofObservationId = (await journalChargebacksPage(app, { ...journalScope, request, body: page.rawBody })) ?? proofObservationId;
        } catch (journalError) {
          // eslint-disable-next-line preserve-caught-error -- the cause holds the INSERT's bound values (the vendor body); only the sanitized summary may travel
          throw new Error(`OFAPI chargebacks page not journaled: ${chargebacksJournalFailure(journalError).summary}`);
        }
      } finally {
        await input.guard.recordResponse(page);
      }
      apiPages += 1;
      rawRows += page.items.length;
      for (const item of page.items) {
        const result = normalizeChargeback(item);
        if (result.status === "ok") {
          normalized.set(result.row.paymentId, result.row);
        } else {
          skippedReasons[result.reason] = (skippedReasons[result.reason] ?? 0) + 1;
        }
      }
      // The client ends the walk on a short page (the route documents no
      // continuation field) and honours explicit continuation if the vendor
      // ever sends one.
      const nextOffset = resolveOfapiListNextOffset(page, {
        pathname: `/${encodeURIComponent(input.ofapiAccountId)}/chargebacks`,
        offset,
        limit: CHARGEBACKS_PAGE_LIMIT,
        baseUrl: app.config?.ofapiBaseUrl,
      });
      if (nextOffset === null) {
        walkComplete = true;
        break;
      }
      offset = nextOffset;
    }
  } finally {
    await egress.close();
  }

  // A full-history walk is all-or-nothing: a truncated one (budget block or page cap) writes NOTHING and leaves no
  // receipt — the next run redoes it against a fresh day budget. Trailing-window partials stay written: the next run
  // re-covers the same 90 days and the writer makes it free.
  if (startDate === undefined && !walkComplete) {
    return result("blocked", blockedReason ?? "full_history_walk_truncated", { apiPages, rawRows, skippedReasons });
  }

  const quiet = input.mode !== "live" || !receipt;
  const summary = emptySummary();
  let linkedGross = 0n;
  let linkedNet = 0n;
  const tally = (state: string, reason: string | null, tier: string, historical: boolean, gross: bigint | null, net: bigint | null, known: boolean) => {
    summary.items += 1;
    summary.byTier[tier] = (summary.byTier[tier] ?? 0) + 1;
    if (known) summary.alreadyRecorded += 1;
    if (historical) summary.historical += 1;
    if (state === "linked") {
      summary.linked += 1;
      linkedGross += gross ?? 0n;
      linkedNet += net ?? 0n;
    } else if (state === "sale_not_counted") {
      summary.saleNotCounted += 1;
    } else {
      summary.unresolved += 1;
      if (reason === "ambiguous_sale") summary.ambiguous += 1;
      if (reason === "missing_platform_date") summary.missingPlatformDate += 1;
    }
  };
  for (const row of normalized.values()) {
    if (row.chargebackAt === null) summary.withoutChargebackDate += 1;
  }

  let written = 0;
  let alertDue = false;
  if (normalized.size > 0) {
    written = await withOfapiSpendTransactionPageLock(app.db, input.pageId, async (db) => {
      const fanIds = Array.from(new Set(Array.from(normalized.values(), (row) => row.fanPlatformUserId)));
      const fanRows = await upsertFans(db, fanIds.map((platformUserId) => ({ platform: "onlyfans", platformUserId })));
      await upsertFanPages(db, fanRows.map((fan) => ({ fanId: fan.id, platformAccountId: input.pageId })));
      const fanIdByPlatformUserId = new Map(fanRows.map((fan) => [fan.platformUserId, fan.id]));

      let dirtyFrom: Date | null = null;
      let count = 0;
      for (const row of normalized.values()) {
        const fanId = fanIdByPlatformUserId.get(row.fanPlatformUserId) ?? null;
        const match = await matchChargebackSale(db, { pageId: input.pageId, fanId, chargeback: row });
        const firstSeenAt = new Date();
        const historical = quiet || (row.chargebackAt !== null && row.chargebackAt < REVERSALS_LIVE_FROM);
        const known = await findPaymentReversalFor(db, {
          pageId: input.pageId, platform: "onlyfans", providerEventRef: row.paymentId, eventKey: `of:${row.paymentId}`,
        });
        const sale = match.sale;
        const reversal = {
          pageId: input.pageId,
          platform: "onlyfans" as const,
          kind: "chargeback" as const,
          lane: input.mode === "live" ? "ofapi" as const : "backfill" as const,
          eventKey: `of:${row.paymentId}`,
          providerEventRef: row.paymentId,
          original: sale,
          matchTier: match.tier,
          notCountedState: match.notCountedState,
          resolveReason: match.reason,
          fanId,
          grossMills: row.grossMills,
          netMills: row.netMills,
          saleAt: row.paymentAt ?? sale?.occurredAt ?? null,
          reversedAt: row.chargebackAt ?? firstSeenAt,
          reversedAtBasis: row.chargebackAt === null ? "first_seen" as const : "platform" as const,
          firstSeenAt,
          isHistorical: historical,
          // A held sale the platform retired never counted; the custom order it paid still learns it (Guard 2).
          writeSuppressedRowWhenNotCounted: sale !== null && !saleCounts(sale) && await customOrderIdOfSale(db, sale.id) !== null,
          row: {
            transactionId: sale === null ? null : `${sale.transactionId}:chargeback`,
            source: "ofapi:rest" as const,
            rawType: "ofapi:chargeback",
            rawStatus: row.rawStatus,
            canonicalType: "chargeback" as const,
            // The chargeback's own date, or when the hub first saw it — never the payment's.
            occurredAt: row.chargebackAt ?? firstSeenAt,
            accountId: input.ofapiAccountId,
            correlationAccountId: row.fanPlatformUserId,
            senderId: row.fanPlatformUserId,
            platformFeeMills: row.platformFeeMills === null ? null : -row.platformFeeMills,
            vatAmountMills: row.vatAmountMills === null ? null : -row.vatAmountMills,
            taxAmountMills: row.taxAmountMills === null ? null : -row.taxAmountMills,
          },
          proofObservationId,
          metadata: { ofapiChargebackId: row.itemId, paymentType: row.paymentType },
        };
        if (input.mode === "dry_run") {
          const decided = known !== null && known.state !== "unresolved"
            ? { state: known.state, resolveReason: known.resolveReason }
            : decideReversalState({ ...reversal, isHistorical: historical || (known?.isHistorical ?? false) });
          tally(decided.state, decided.resolveReason, match.tier, historical, sale?.grossAmountMills ?? null, sale?.creatorNetAmountMills ?? null, known !== null);
          count += 1;
          continue;
        }
        const recorded = await recordReversal(db, reversal);
        tally(recorded.event.state, recorded.event.resolveReason, match.tier, recorded.event.isHistorical,
          recorded.event.state === "linked" ? recorded.event.grossMills : null,
          recorded.event.state === "linked" ? recorded.event.netMills : null, !recorded.created);
        alertDue ||= recorded.alertDue;
        if (recorded.dirtyFrom !== null && (dirtyFrom === null || recorded.dirtyFrom < dirtyFrom)) dirtyFrom = recorded.dirtyFrom;
        count += 1;
      }
      if (dirtyFrom) {
        await rebuildSpenderProjections(db, input.pageId, dirtyFrom);
        await rebuildRevenueRollups(db, input.pageId, dirtyFrom);
      }
      return count;
    });
  }
  summary.linkedGrossMills = linkedGross.toString();
  summary.linkedNetMills = linkedNet.toString();
  if (alertDue) wakePaymentReversalAlerts(app);

  if (walkComplete && input.mode !== "dry_run" && proofObservationId !== null) {
    // The receipt: a complete walk of the page's chargebacks — the whole history once, then every trailing window.
    const dates = Array.from(normalized.values(), (row) => (row.chargebackAt ?? row.paymentAt)?.getTime() ?? Number.NaN)
      .filter((time) => Number.isFinite(time));
    await upsertCaptureCoverage(app.db, {
      pageId: input.pageId,
      platform: "onlyfans",
      plane: CAPTURE_COVERAGE_PLANES.refunds,
      scopeRef: REFUNDS_COVERAGE_SCOPES.ofapiChargebacks,
      status: startDate === undefined ? "provider_exhausted" : "window_captured",
      acquisitionMode: "retroactive",
      proof: "terminal_response",
      oldestCapturedAt: startDate === undefined
        ? (dates.length > 0 ? new Date(Math.min(...dates)) : null)
        : new Date(now.getTime() - CHARGEBACKS_LOOKBACK_DAYS * 24 * 60 * 60 * 1000),
      newestCapturedAt: now,
      observedUniqueCount: normalized.size,
      proofObservationId,
      cursor: { mode: input.mode, walk: startDate === undefined ? "full_history" : "trailing_90d" },
    });
  }

  return result(walkComplete ? "written" : "blocked", walkComplete ? null : blockedReason ?? "trailing_walk_truncated", {
    apiPages,
    rawRows,
    writtenRows: written,
    skippedReasons,
    summary,
  });
}

export async function runOfapiChargebacksReconcile(
  app: AppContext,
  options?: { mode?: OfapiChargebacksMode; pageLabels?: readonly string[] },
) {
  const mode = options?.mode ?? "live";
  const mapped = (await listOfapiMappedPages(app.db))
    .filter((page) => page.platform === "onlyfans")
    .filter((page) => options?.pageLabels === undefined || options.pageLabels.length === 0 || options.pageLabels.includes(page.label));
  const enabledLabels = mode === "live"
    ? reversalPageLabels(await loadEffectiveConfigField(app.db, app.config, "ofapiReversalPages"))
    : null;
  const guard = createOfapiRestGuard(app, {
    // Backstop sized for first walks (the day's credit budget governs real
    // spend); trailing-mode pages barely touch it.
    maxRequestsPerRun: CHARGEBACKS_FIRST_WALK_MAX_PAGES * Math.max(1, mapped.length),
    budgetScope: "backfill",
  });

  const pages: OfapiChargebacksPageResult[] = [];
  for (const page of mapped) {
    try {
      pages.push(await reconcilePage(app, {
        pageId: page.id,
        pageLabel: page.label,
        ofapiAccountId: page.ofapiAccountId,
        ofapiAuthStatus: page.ofapiAuthStatus,
        guard,
        mode,
        enabledLabels,
      }));
    } catch (error) {
      // A failed request has no response with which to settle the reservation.
      // Keep its DB estimate charged conservatively, but clear the in-memory
      // lifecycle token so this page cannot prevent the next mapped page from
      // using the shared guard.
      guard.abandonPendingReservation();
      const reason = error instanceof Error ? error.message : String(error);
      pages.push({
        pageLabel: page.label,
        status: "failed",
        reason,
        apiPages: 0,
        rawRows: 0,
        writtenRows: 0,
        skippedReasons: {},
      });
      app.logger.error({
        err: error,
        pageId: page.id,
        pageLabel: page.label,
      }, "OFAPI chargebacks reconcile failed for page; continuing with remaining pages");
    }
  }

  if (mode === "live") {
    const failed = pages.filter((page) => page.status === "failed");
    // The pages it means to read: one it stands down on by design (another writer, switched off) is not evidence
    // either way, and must not keep the incident open for good.
    const enabledPages = pages.filter((page) => page.status !== "skipped");
    if (failed.length > 0) {
      const shown = failed.slice(0, 5)
        .map((page) => `${page.pageLabel}: ${page.reason ?? "unknown error"}`)
        .join("; ");
      const remainder = failed.length > 5 ? `; +${failed.length - 5} more` : "";
      await notifyOfapiGlobalIncident(app, {
        kind: "ofapi_chargebacks_reconcile_failed",
        errorSummary: `${failed.length} page(s) failed: ${shown}${remainder}`,
      });
    } else if (enabledPages.length > 0 && enabledPages.every((page) => page.status === "written")) {
      // Do not resolve on a blocked pass: that is not positive evidence that the failed page recovered. A fully
      // written pass of every page it reads is.
      await resolveOfapiGlobalIncident(app, {
        kind: "ofapi_chargebacks_reconcile_failed",
      });
    }
  }

  const blocked = pages.filter((page) => page.status === "blocked");
  if (blocked.length > 0) {
    // Warn-level so a page stuck in perpetual first-walk retry (budget
    // starvation or the cap) is greppably distinct from healthy runs.
    app.logger.warn({
      blocked: blocked.map((page) => ({ label: page.pageLabel, reason: page.reason })),
    }, "OFAPI chargebacks reconcile blocked for some pages");
  }
  app.logger.info({
    mode,
    pages: pages.map((page) => ({
      label: page.pageLabel,
      status: page.status,
      reason: page.reason,
      apiPages: page.apiPages,
      rawRows: page.rawRows,
      writtenRows: page.writtenRows,
      summary: page.summary,
    })),
  }, "OFAPI chargebacks reconcile complete");

  return { pages };
}

export async function ensureOfapiChargebacksQueue(
  boss: SyncQueueLifecycleClient,
  createdQueues?: Set<string>,
) {
  await ensureQueueCreated(
    boss,
    OFAPI_CHARGEBACKS_RECONCILE_QUEUE,
    OFAPI_CHARGEBACKS_QUEUE_OPTIONS,
    createdQueues,
  );

  // createQueue uses ON CONFLICT DO NOTHING, so production queues retain old
  // mutable defaults unless they are explicitly reconciled after creation.
  await boss.updateQueue(OFAPI_CHARGEBACKS_RECONCILE_QUEUE, {
    retryLimit: OFAPI_CHARGEBACKS_QUEUE_OPTIONS.retryLimit,
  });

  const queue = await boss.getQueue(OFAPI_CHARGEBACKS_RECONCILE_QUEUE);
  if (
    !queue ||
    queue.policy !== OFAPI_CHARGEBACKS_QUEUE_OPTIONS.policy ||
    queue.retryLimit !== OFAPI_CHARGEBACKS_QUEUE_OPTIONS.retryLimit
  ) {
    throw new Error(
      `Queue ${OFAPI_CHARGEBACKS_RECONCILE_QUEUE} configuration drift: expected ` +
      `policy=${OFAPI_CHARGEBACKS_QUEUE_OPTIONS.policy}, ` +
      `retryLimit=${OFAPI_CHARGEBACKS_QUEUE_OPTIONS.retryLimit}`,
    );
  }
}

export async function ensureOfapiChargebacksSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) {
    return;
  }
  // Twice a day, 03:10 and 15:10 UTC: a chargeback the ChatSpace tab missed waits at most 12 hours (about two credits
  // a day a page).
  await boss.schedule(OFAPI_CHARGEBACKS_RECONCILE_QUEUE, "10 3,15 * * *", null, { tz: "UTC" });
}

export async function startOfapiChargebacksWorker(
  app: AppContext,
  boss: {
    work: (
      queue: string,
      options: { batchSize: number },
      handler: () => Promise<void>,
    ) => Promise<unknown>;
  },
) {
  await boss.work(OFAPI_CHARGEBACKS_RECONCILE_QUEUE, CRON_SWEEP_WORK_OPTIONS, async () => {
    const result = await runOfapiChargebacksReconcile(app);
    const failed = result.pages.filter((page) => page.status === "failed");
    if (failed.length > 0) {
      // Page isolation lets the rest of the fleet converge first; throwing
      // afterwards preserves pg-boss's terminal failed state for operators.
      throw new Error(`OFAPI chargebacks reconcile failed for ${failed.length} page(s)`);
    }
  });
}
