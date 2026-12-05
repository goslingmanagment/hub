import { InvalidArgumentError, type Command } from "commander";

import { createAppContext } from "../bootstrap.ts";
import { recordAudit } from "./auth.ts";
import { runOfapiChargebacksReconcile, type ChargebacksPlanSummary } from "./ofapi-chargebacks-sync.ts";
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

export function registerPaymentReversalCommands(program: Command): void {
  const reversals = program
    .command("reversals")
    .description("Chargebacks and refunds: the history backfill and voiding an event");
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
}
