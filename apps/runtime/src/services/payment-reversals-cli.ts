import { InvalidArgumentError, type Command } from "commander";

import { findPageByLabel, listPagesByPlatform, withOfapiSpendTransactionPageLock } from "@agency_hub_core/db";

import { createAppContext, type AppContext } from "../bootstrap.ts";
import { recordAudit } from "./auth.ts";
import { reconcileFanslyStatsRefundsForPage, stampFanslyRefundsCoverage, type FanslyRefundsPageResult } from "./fansly-refunds.ts";
import { runOfapiChargebacksReconcile, type ChargebacksPlanSummary } from "./ofapi-chargebacks-sync.ts";
import { reconcilePaymentReversalMatters } from "./payment-reversal-matters.ts";
import { linkPaymentReversal, ReversalLinkRefusedError } from "./payment-reversal-link.ts";
import { voidPaymentReversal } from "./payment-reversals.ts";

/**
 * Chargebacks and refunds, the owner's CLI (0454):
 *  - `reversals backfill --platform onlyfans [--page <label>…] [--dry-run | --execute]` — the OFAPI chargebacks walk of
 *    the whole history. `--dry-run` (the default) journals the vendor's pages and prints how every chargeback would land
 *    — linked, not counted, ambiguous, history without the vendor's date — and writes nothing else. `--execute` records
 *    them quietly (history: no Telegram, one summary here) and leaves the receipt the twice-daily reconcile and the
 *    ChatSpace deep pass start from. Credits: about one per 100 chargebacks a page.
 *  - `reversals void --id <event> --reason <text>` — the event was wrong or the platform gave the money back (a won
 *    dispute): its negative row stops counting (`voided_reversal`) and the page's rollups are rebuilt.
 *  - `reversals detect (--page <label>… | --all-fansly-pages) [--from <YYYY-MM-DD>] [--dry-run | --execute]` —
 *    Fansly's refunds from the creator statistics Hub already holds (no Fansly request): `--dry-run` (the default)
 *    prints the refund days, the events they would become and the local sales of the same net; `--execute` records
 *    them quietly as history (no Telegram) and leaves the `fansly_stats_refunds` receipt.
 *  - `reversals link --id <event> --sale <transaction id | row id> --reason <text>` — the owner ties an unlinked or
 *    unresolved event to the page's sale they confirmed (outside Hub): its money row is written beside the sale, dated
 *    the event's own day, and the rollups are rebuilt.
 */

function parseEventId(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new InvalidArgumentError("an event id (a positive integer)");
  return id;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** One summary of a backfill over its pages. Pure. */
export function totalChargebacksSummary(summaries: ReadonlyArray<ChargebacksPlanSummary | undefined>): ChargebacksPlanSummary {
  const total: ChargebacksPlanSummary = {
    items: 0, linked: 0, saleNotCounted: 0, unresolved: 0, ambiguous: 0, missingPlatformDate: 0, withoutChargebackDate: 0,
    historical: 0, alreadyRecorded: 0, byTier: {}, linkedGrossMills: "0", linkedNetMills: "0",
  };
  for (const summary of summaries) {
    if (summary === undefined) continue;
    for (const key of ["items", "linked", "saleNotCounted", "unresolved", "ambiguous", "missingPlatformDate", "withoutChargebackDate", "historical", "alreadyRecorded"] as const) {
      total[key] += summary[key];
    }
    for (const [tier, count] of Object.entries(summary.byTier)) total.byTier[tier] = (total.byTier[tier] ?? 0) + count;
    total.linkedGrossMills = (BigInt(total.linkedGrossMills) + BigInt(summary.linkedGrossMills)).toString();
    total.linkedNetMills = (BigInt(total.linkedNetMills) + BigInt(summary.linkedNetMills)).toString();
  }
  return total;
}

function parseDay(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new InvalidArgumentError("a day, YYYY-MM-DD");
  const day = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value) throw new InvalidArgumentError("a day, YYYY-MM-DD");
  return day;
}

/** The Fansly pages a detect walks: the named ones (any Fansly page), or every live active one. */
async function fanslyPagesOf(app: AppContext, options: { page: string[]; allFanslyPages?: boolean }) {
  if (options.allFanslyPages === true) {
    if (options.page.length > 0) throw new Error("pass either --page or --all-fansly-pages");
    return (await listPagesByPlatform(app.db, "fansly")).map((page) => ({ id: page.id, label: page.label }));
  }
  if (options.page.length === 0) throw new Error("name the pages: --page <label> (repeatable) or --all-fansly-pages");
  const pages = [];
  for (const label of options.page) {
    const page = (await findPageByLabel(app.db, label))?.page;
    if (page === undefined || page.deletedAt !== null) throw new Error(`No page ${label}`);
    if (page.platform !== "fansly") throw new Error(`${label} is not a Fansly page`);
    pages.push({ id: page.id, label: page.label });
  }
  return pages;
}

/** A detect's page as printed: its buckets and what they became (or would). Pure. */
export function detectPageSummary(label: string, result: FanslyRefundsPageResult, coverage: { oldest: Date; newest: Date } | null) {
  const events = result.buckets.flatMap((bucket) => (bucket.created === null ? [] : [{ day: bucket.day, productType: bucket.productType, ...bucket.created }]));
  return {
    page: label,
    refundDays: result.buckets.length,
    unresolvedDays: result.buckets.filter((bucket) => bucket.status === "unresolved").length,
    events: events.length,
    eventsWithHints: events.filter((event) => event.candidateSales.length > 0).length,
    buckets: result.buckets,
    coverage: coverage === null ? null : { oldest: coverage.oldest.toISOString(), newest: coverage.newest.toISOString() },
  };
}

/**
 * `reversals detect`: each page's refund days reconciled — on a dry run only planned (nothing written, not even the
 * buckets); with `execute`, under the page's money lock, recorded quietly as history with the lane's receipt, and
 * audited (`admin.reversals_detect`).
 */
export async function detectFanslyRefunds(
  app: Pick<AppContext, "db">,
  input: { pages: ReadonlyArray<{ id: number; label: string }>; from: Date | null; execute: boolean; now?: Date },
) {
  const now = input.now ?? new Date();
  const summaries = [];
  for (const page of input.pages) {
    const reconcile = { pageId: page.id, from: input.from, mode: "backfill" as const, now };
    if (!input.execute) {
      summaries.push(detectPageSummary(page.label, await reconcileFanslyStatsRefundsForPage(app.db, { ...reconcile, dryRun: true }), null));
      continue;
    }
    const done = await withOfapiSpendTransactionPageLock(app.db, page.id, async (db) => ({
      result: await reconcileFanslyStatsRefundsForPage(db, reconcile),
      coverage: await stampFanslyRefundsCoverage(db, { pageId: page.id }),
    }));
    summaries.push(detectPageSummary(page.label, done.result, done.coverage));
  }
  const total = {
    pages: summaries.length,
    refundDays: summaries.reduce((n, page) => n + page.refundDays, 0),
    events: summaries.reduce((n, page) => n + page.events, 0),
    eventsWithHints: summaries.reduce((n, page) => n + page.eventsWithHints, 0),
  };
  if (input.execute) {
    await recordAudit(app, {
      source: "cli",
      actorUserId: null,
      eventType: "admin.reversals_detect",
      metadata: {
        platform: "fansly",
        from: input.from?.toISOString().slice(0, 10) ?? null,
        pages: summaries.map((page) => ({ page: page.page, refundDays: page.refundDays, events: page.events, coverage: page.coverage })),
        total,
      },
    });
  }
  return { platform: "fansly", mode: input.execute ? "execute" : "dry_run", pages: summaries, total };
}

export function registerPaymentReversalCommands(program: Command): void {
  const reversals = program
    .command("reversals")
    .description("Chargebacks and refunds: the history backfill, Fansly's refunds from its statistics, linking and voiding an event");
  reversals
    .command("backfill")
    .description("Walk a platform's chargebacks over the whole history: --dry-run (default) prints how they would land; --execute records them quietly as history and leaves the receipt")
    .requiredOption("--platform <platform>", "onlyfans (Fansly's refunds lane comes later)")
    .option("--page <label>", "an OnlyFans page label; may be repeated (default: every page OFAPI is mapped to)", collect, [])
    .option("--dry-run", "walk and print the plan; write nothing but the vendor's journal (default)")
    .option("--execute", "record the chargebacks (quietly: no Telegram) and the receipt")
    .action(async (options: { platform: string; page: string[]; dryRun?: boolean; execute?: boolean }) => {
      if (options.platform !== "onlyfans") throw new Error("--platform onlyfans is the only one so far");
      if (options.dryRun === true && options.execute === true) throw new Error("pass either --dry-run or --execute");
      const execute = options.execute === true;
      const app = await createAppContext();
      try {
        const result = await runOfapiChargebacksReconcile(app, {
          mode: execute ? "backfill" : "dry_run",
          pageLabels: options.page,
        });
        const total = totalChargebacksSummary(result.pages.map((page) => page.summary));
        if (execute) {
          await recordAudit(app, {
            source: "cli",
            actorUserId: null,
            eventType: "admin.reversals_backfill",
            metadata: { platform: options.platform, pages: result.pages.map((page) => ({ page: page.pageLabel, status: page.status, reason: page.reason })), total },
          });
        }
        console.log(JSON.stringify({
          platform: options.platform,
          mode: execute ? "execute" : "dry_run",
          pages: result.pages.map((page) => ({
            page: page.pageLabel,
            status: page.status,
            reason: page.reason,
            apiPages: page.apiPages,
            chargebacks: page.rawRows,
            skipped: page.skippedReasons,
            summary: page.summary ?? null,
          })),
          total,
        }, null, 2));
      } finally {
        await app.close();
      }
    });

  reversals
    .command("void")
    .description("Void a chargeback or refund event (wrong, or the platform gave the money back): its negative row stops counting and the rollups are rebuilt")
    .requiredOption("--id <eventId>", "payment_reversals id", parseEventId)
    .requiredOption("--reason <text>", "why (kept on the event)")
    .action(async (options: { id: number; reason: string }) => {
      const reason = options.reason.trim();
      if (reason === "") throw new Error("--reason must say why");
      const app = await createAppContext();
      try {
        const voided = await voidPaymentReversal(app, { id: options.id, reason });
        if (voided === null) throw new Error(`No reversal event ${options.id}`);
        await recordAudit(app, {
          source: "cli",
          actorUserId: null,
          eventType: "admin.reversal_void",
          platformAccountId: voided.event.platformAccountId,
          metadata: { eventId: voided.event.id, reason, deactivatedFrom: voided.deactivatedFrom?.toISOString() ?? null },
        });
        console.log(JSON.stringify({
          eventId: voided.event.id,
          state: voided.event.state,
          reversalRowVoided: voided.deactivatedFrom !== null,
          rollupsFrom: voided.deactivatedFrom?.toISOString() ?? null,
        }, null, 2));
      } finally {
        await app.close();
      }
    });

  reversals
    .command("detect")
    .description("Fansly's refunds from the creator statistics Hub holds (no Fansly request): --dry-run (default) prints the refund days and the events they would become; --execute records them quietly as history and leaves the receipt")
    .option("--page <label>", "a Fansly page label; may be repeated", collect, [])
    .option("--all-fansly-pages", "every live active Fansly page")
    .option("--from <day>", "the first statistics day to read, YYYY-MM-DD (default: the whole history)", parseDay)
    .option("--dry-run", "print the plan; write nothing (default)")
    .option("--execute", "record the events (quietly: no Telegram), the day buckets and the receipt")
    .action(async (options: { page: string[]; allFanslyPages?: boolean; from?: Date; dryRun?: boolean; execute?: boolean }) => {
      if (options.dryRun === true && options.execute === true) throw new Error("pass either --dry-run or --execute");
      const app = await createAppContext();
      try {
        const pages = await fanslyPagesOf(app, options);
        const detected = await detectFanslyRefunds(app, { pages, from: options.from ?? null, execute: options.execute === true });
        console.log(JSON.stringify(detected, null, 2));
      } finally {
        await app.close();
      }
    });

  reversals
    .command("link")
    .description("Tie an unlinked or unresolved event to the page's sale the owner confirmed: the sale's figures negated beside it, dated the event's own day")
    .requiredOption("--id <eventId>", "payment_reversals id", parseEventId)
    .requiredOption("--sale <ref>", "the sale: its transaction id (or its transactions row id) on the event's page")
    .requiredOption("--reason <text>", "how the owner knows (kept on the event)")
    .action(async (options: { id: number; sale: string; reason: string }) => {
      const reason = options.reason.trim();
      if (reason === "") throw new Error("--reason must say how you know");
      const app = await createAppContext();
      try {
        let linked;
        try {
          linked = await linkPaymentReversal(app, { id: options.id, sale: options.sale, reason });
        } catch (error) {
          if (error instanceof ReversalLinkRefusedError) throw new Error(`Not linked: ${error.message}`, { cause: error });
          throw error;
        }
        await recordAudit(app, {
          source: "cli",
          actorUserId: null,
          eventType: "admin.reversal_link",
          platformAccountId: linked.event.platformAccountId,
          metadata: {
            eventId: linked.event.id,
            sale: linked.sale.transactionId,
            saleRowId: linked.sale.id,
            reversalRowId: linked.reversalRowId,
            reason,
            rollupsFrom: linked.rollupsFrom.toISOString(),
          },
        });
        // The owner's review follows at once (the minutely sweep would too).
        const matters = await reconcilePaymentReversalMatters(app);
        console.log(JSON.stringify({
          eventId: linked.event.id,
          state: linked.event.state,
          sale: linked.sale.transactionId,
          reversalRowId: linked.reversalRowId,
          grossMills: linked.event.grossMills?.toString() ?? null,
          netMills: linked.event.netMills?.toString() ?? null,
          moneyDate: (linked.event.reversedAt ?? linked.event.firstSeenAt).toISOString(),
          rollupsFrom: linked.rollupsFrom.toISOString(),
          bucket: linked.bucket,
          matters,
        }, null, 2));
      } finally {
        await app.close();
      }
    });
}
