import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { buildFanslyWsRecoveryManifest } from "./services/fansly-ws-recovery-manifest.ts";
import { applyFanslyWsLive, fanslyWsLivePayloadResolver } from "./services/fansly-ws/live-apply.ts";
import { routeFanslyWsReceiptDemand } from "./sync/fansly/ws/route-receipt.ts";
import { pathToFileURL } from "node:url";

import { Command, InvalidArgumentError } from "commander";
import { PgBoss } from "pg-boss";

import {
  AGENT_CAPABILITIES,
  adminAiPersonaCreateBodySchema,
  adminAiPersonaOpenerCreateBodySchema,
  aiNoteFieldsSchema,
  aiNoteValuesSchema,
  isAgentCapability,
  type AgentCapability,
} from "@agency_hub_core/contracts";
import {
  assertDomainEventTargetMonthsAttached,
  createModel,
  createDb,
  createPool,
  DomainEventTargetMonthsUnattachedError,
  findPageByLabel,
  findUserById,
  findUserByUsername,
  insertDeliveryAttempt,
  insertErasureLog,
  listPendingFanslyWsLiveReceipts,
  TrafficBindingsConflictError,
  getPagePublishingSettings,
  listAgentKeys,
  listPublicationPages,
} from "@agency_hub_core/db";
import {
  createProxyRequestDispatcher,
  createLogger,
  loadConfig,
  createRequestDispatcher,
  creatableUserRoles,
  formatMaskedProxyUrl,
  formatUsdFromMills,
  parsePeriod,
  parseTrafficInstant,
  redactSensitiveText,
  millsFromInteger,
  normalizeProviderStreamFailure,
  undiciRequest,
  type AiProviderFailureClassification,
  type ConfigOverrideValue,
  type Platform,
  type ProxyConfig,
  type TransactionType,
  millsToNumber,
} from "@agency_hub_core/shared";

import { createAppContext } from "./bootstrap.ts";
import {
  canonicalCapabilities,
  issueAgentKey,
  issueOwnerAgentKey,
  listAgentKeysDetailed,
  replaceAgentKey,
  updateAgentKeyCapabilities,
  updateAgentKeyPages,
} from "./services/agent-keys.ts";
import { registerSyncEngineCommands } from "./sync/cli.ts";
import { registerPeopleCommands } from "./services/people/cli.ts";
import { registerMatterCheckCommands } from "./services/matter-checks-cli.ts";
import { registerCustomOrderCommands } from "./services/custom-orders/cli.ts";
import { AiGatewayTerminalStreamConsumer, buildAiGatewayTerminalRecord } from "./services/ai-gateway.ts";
import {
  applyLiveConfigPatches,
  assertLiveEditableConfigKey,
  clearLiveConfigOverride,
  describeLiveConfigKey,
  parseLiveConfigCliValue,
} from "./services/live-config.ts";
import {
  confirmFanslySendGuardHolderTerminated,
  confirmFanslySendGuardHostsTerminated,
  getFanslySendGuards,
  readFanslySendGuardStatus,
} from "./services/fansly-send-guard/index.ts";
import { buildFanslySendGuardReport } from "./services/fansly-send-guard/report.ts";
import { registerSyncAlertsCommands } from "./sync/cli/alerts.ts";
import { registerSyncChainCommands } from "./sync/cli/chain.ts";
import { registerSaleRuleCommands } from "./services/sale-rule-cli.ts";
import { registerShiftBookCommands } from "./services/shift-book-check.ts";
import { registerShiftNumbersCommands } from "./services/shift-numbers-cli.ts";
import { registerSaleClaimCommands } from "./services/sale-claims-cli.ts";
import { registerPaymentReversalCommands } from "./services/payment-reversals-cli.ts";
import { registerConnectivityCommands } from "./services/client-connectivity-cli.ts";
import { registerWorkboardCompareCommand } from "./services/workboard-compare/index.ts";
import { registerPotsCommands } from "./services/pots-cli.ts";
import { registerSyncChatsCommands } from "./sync/cli/chats.ts";
import { registerSyncCheckCommands } from "./sync/cli/checks.ts";
import { registerSyncExcludedCommands } from "./sync/cli/excluded.ts";
import { registerSyncHistoryCommands } from "./sync/cli/history.ts";
import { registerSyncPublicLookupCommands } from "./sync/cli/public-lookup.ts";
import { verifyPageOnEngine } from "./services/sync-engine-account.ts";
import {
  runOfapiTransactionsBackfill,
  type OfapiTransactionsBackfillResult,
} from "./services/ofapi-transactions-backfill.ts";
import { backfillOnlyFansPageMetadata } from "./services/onlyfans-page-metadata-backfill.ts";
import { onboardOnlyFansPage } from "./services/page-onboarding.ts";
import { managedPageByLabel, switchPageManage } from "./services/page-changes/service.ts";
import { removePageProxy } from "./services/page-proxies.ts";
import {
  removeVoiceProfile,
  setVoiceProfile,
  showVoiceProfile,
} from "./services/voice-profiles.ts";
import { runCanonicalization } from "./services/canonicalize-driver.ts";
import { runOfapiBindingReconcile } from "./services/ofapi-binding-reconcile.ts";
import { queueOfapiLinkStatsRunsAfterOperatorRebind } from "./services/ofapi-link-stats-sync.ts";
import { rebuildLinkFanProjection } from "./services/ofapi-link-fans-projection.ts";
import {
  runTrafficBindingsImport,
  runTrafficBindingsList,
  runTrafficBindingsSet,
  runTrafficChannelCounterPage,
  runTrafficContractorLedgerNames,
  TrafficBindingsFileError,
  trafficCliActor,
} from "./services/traffic-bindings.ts";
import { runTransactionTipContextsBackfill } from "./services/transaction-tip-contexts-backfill.ts";
import { runDmCorrectionsLineageIntake } from "./services/dm-corrections-lineage-intake.ts";
import { runOfapiPpvRefRepair } from "./services/ofapi-ppv-ref-repair.ts";
import { runPpvPurchaseBackfill } from "./services/ppv-purchase-backfill.ts";
import {
  DM_ONLY_PRUNE_DEFAULT_WAIT_MS,
  runFanslyMediaStatsDmOnlyPrune,
} from "./services/fansly-media-stats-dm-only-prune.ts";
import {
  listFanslyBackscrollManifest,
} from "@agency_hub_core/db";
import {
  runMessageArchiveBackfills,
  runMessageArchiveProjection,
} from "./services/projections/message-archive.ts";
import {
  findProjection,
  projectionNames,
  rebuildRegisteredProjection,
} from "./services/projections/registry.ts";
import {
  assignPageToUser,
  createUserAccount,
  deactivateUser,
  deleteUser,
  listUsersDetailed,
  reactivateUser,
  recordAudit,
  setUserPassword,
  unassignPageFromUser,
} from "./services/auth.ts";
import { getModelRevenueReport, getPageRevenueReport } from "./services/reporting.ts";
import { sendManualDailyRevenueTelegramReport } from "./services/telegram-report.ts";
import { sendTelegramTestMessage } from "./services/telegram.ts";
import {
  verifyServiceEgress,
  type ServiceEgressConsumerSelection,
} from "./services/service-egress-verify.ts";
import {
  resolveStoredProxyConfig,
  resolveStoredProxyEgressKey,
} from "./services/page-context.ts";
import { requestPageSync, waitForRequestedSyncRequests } from "./services/sync-control.ts";
import { getSyncMonitorSnapshot } from "./services/sync-monitor.ts";
import { renderSyncMonitor } from "./services/sync-monitor-view.ts";
import {
  fanSpendForPage,
  getStatusDetail,
  getStatusWatchSnapshot,
  listFans,
  listFollowers,
  listModels,
  listPages,
  listStatus,
  listSubscribers,
} from "./services/sync.ts";
import { resolvePublishingStoppedIncident } from "./services/notification-incidents.ts";
import { approvePublications, updatePublicationSettings } from "./services/publications.ts";
import { deleteFanslyPublication } from "./services/publications-fansly-delete.ts";
import { resolvePageContext } from "./services/page-context.ts";
import { registerSandboxCommands } from "./services/sandbox/cli.ts";
import { ensureSyncQueues, sendSyncPlannerWakeup } from "./services/sync-queue.ts";
import {
  buildStatusRows,
  listStalledRuns,
  renderStatusDetail,
  renderSyntheticStallLine,
  renderWatchEventLine,
  renderWatchTty,
} from "./services/sync/view.ts";

function requireCustomPeriod(from?: string, to?: string) {
  if (!from || !to) {
    throw new Error("Custom period requires from/to dates");
  }

  return { from, to };
}

function parseUserId(value: string): number {
  const parsed = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`Expected an immutable positive user ID, received "${value}"`);
  }
  return parsed;
}

function parseStrictPositiveInt(value: string): number {
  const parsed = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`Expected a positive integer, received "${value}"`);
  }
  return parsed;
}

function parsePositiveInt(value: string) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, received "${value}"`);
  }
  return parsed;
}

function parseNonnegativeInt(value: string) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Expected a non-negative safe integer, received "${value}"`);
  }
  return parsed;
}

function parseServiceEgressConsumer(value: string): ServiceEgressConsumerSelection {
  if (value === "elevenlabs" || value === "telegram" || value === "all") {
    return value;
  }
  throw new InvalidArgumentError("Expected elevenlabs, telegram, or all");
}

function parseDateOption(value: string) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Expected an ISO date or timestamp, received "${value}"`);
  }
  return parsed;
}

function parseSinceOption(value: string) {
  const relative = value.match(/^(\d+)([mhd])$/i);
  if (relative) {
    const amount = Number.parseInt(relative[1]!, 10);
    const unit = relative[2]!.toLowerCase();
    const multiplier = unit === "m"
      ? 60_000
      : unit === "h"
        ? 60 * 60_000
        : 24 * 60 * 60_000;
    return new Date(Date.now() - amount * multiplier);
  }

  return parseDateOption(value);
}

function formatCell(value: unknown) {
  if (value === null || value === undefined) {
    return "";
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  return String(value);
}

function printRows(headers: string[], rows: Array<unknown[]>) {
  console.log(headers.join("\t"));
  for (const row of rows) {
    console.log(row.map((value) => formatCell(value)).join("\t"));
  }
}

async function readSecretOption(input: {
  value?: string;
  file?: string;
  env?: string;
  label: string;
}) {
  const provided = [
    input.value !== undefined,
    input.file !== undefined,
    input.env !== undefined,
  ].filter(Boolean).length;
  if (provided > 1) {
    throw new Error(`Use only one of --${input.label}, --${input.label}-file, or --${input.label}-env`);
  }

  if (input.value !== undefined) {
    return input.value;
  }
  if (input.file !== undefined) {
    return (await readFile(input.file, "utf8")).replace(/\r?\n$/, "");
  }
  if (input.env !== undefined) {
    const value = process.env[input.env];
    if (value === undefined) {
      throw new Error(`Environment variable ${input.env} is not set`);
    }
    return value;
  }

  return undefined;
}

async function readPasswordOption(options: {
  password?: string;
  passwordFile?: string;
  passwordEnv?: string;
}) {
  return readSecretOption({
    ...(options.password === undefined ? {} : { value: options.password }),
    ...(options.passwordFile === undefined ? {} : { file: options.passwordFile }),
    ...(options.passwordEnv === undefined ? {} : { env: options.passwordEnv }),
    label: "password",
  });
}

function collectStringOption(value: string, previous: string[] = []) {
  return [...previous, value];
}

async function lookupExitIpViaDispatcher(input: { url: string } | null) {
  const dispatcher = input
    ? createProxyRequestDispatcher(input)
    : createRequestDispatcher();

  try {
    const { statusCode, body } = await undiciRequest("https://api.ipify.org?format=json", {
      method: "GET",
      signal: AbortSignal.timeout(30_000),
      dispatcher,
    });
    const text = await body.text();
    if (statusCode < 200 || statusCode >= 300) {
      throw new Error(`IP check returned HTTP ${statusCode}`);
    }

    const payload = JSON.parse(text) as { ip?: unknown };
    if (typeof payload.ip !== "string" || payload.ip.length === 0) {
      throw new Error("IP check returned an invalid payload");
    }

    return payload.ip;
  } finally {
    await dispatcher.close().catch(() => undefined);
  }
}

function describeExitIpLookupError(error: unknown) {
  return redactSensitiveText(error instanceof Error ? error.message : String(error));
}

async function resolvePageRoute(app: Awaited<ReturnType<typeof createAppContext>>, pageLabel: string) {
  const stored = await findPageByLabel(app.db, pageLabel);
  if (!stored) {
    throw new Error(`Page not found for label "${pageLabel}"`);
  }

  return {
    pageLabel: stored.page.label,
    platform: stored.page.platform,
    proxy: resolveStoredProxyConfig(app, stored.proxy),
    egressKey: resolveStoredProxyEgressKey(stored.proxy),
  };
}

async function resolvePageEgressSummary(input: {
  pageLabel: string;
  platform: Platform;
  proxy: ProxyConfig | null;
  egressKey: string;
}) {
  try {
    return {
      ...input,
      route: input.proxy ? formatMaskedProxyUrl(input.proxy) : "direct",
      egressKey: input.egressKey,
      exitIp: await lookupExitIpViaDispatcher(input.proxy),
      exitIpError: null,
    };
  } catch (error) {
    return {
      ...input,
      route: input.proxy ? formatMaskedProxyUrl(input.proxy) : "direct",
      egressKey: input.egressKey,
      exitIp: null,
      exitIpError: describeExitIpLookupError(error),
    };
  }
}

function printPageEgressSummary(summary: Awaited<ReturnType<typeof resolvePageEgressSummary>>) {
  console.log(`Page: ${summary.pageLabel}`);
  console.log(`Platform: ${summary.platform}`);
  console.log(`Egress key: ${summary.egressKey}`);
  console.log(`Route: ${summary.route}`);
  console.log(
    `Exit IP: ${summary.exitIp ?? `unavailable (${summary.exitIpError ?? "unknown error"})`}`,
  );
}

async function watchStatus(
  options: {
    page?: string;
    limit: number;
    since?: Date;
  },
) {
  const app = await createAppContext();
  let afterEventId = 0;
  const emittedStalledRuns = new Set<number>();
  let stopped = false;
  const handleStop = () => {
    stopped = true;
  };

  process.once("SIGINT", handleStop);
  process.once("SIGTERM", handleStop);

  try {
    while (!stopped) {
      const snapshot = await getStatusWatchSnapshot(app, {
        ...(options.page === undefined ? {} : { pageLabel: options.page }),
        limit: options.limit,
        ...(options.since === undefined ? {} : { since: options.since }),
        afterEventId,
      });

      if (snapshot.events.length > 0) {
        afterEventId = snapshot.events[snapshot.events.length - 1]!.id;
      }

      if (process.stdout.isTTY) {
        process.stdout.write("\u001bc");
        console.log(renderWatchTty(snapshot));
      } else {
        for (const event of snapshot.events) {
          console.log(renderWatchEventLine(event));
        }

        const stalledRuns = listStalledRuns(snapshot);
        const stalledRunIds = new Set(stalledRuns.map((run) => run.runId));
        for (const run of stalledRuns) {
          if (!emittedStalledRuns.has(run.runId)) {
            console.log(renderSyntheticStallLine(run));
            emittedStalledRuns.add(run.runId);
          }
        }

        for (const runId of Array.from(emittedStalledRuns)) {
          if (!stalledRunIds.has(runId)) {
            emittedStalledRuns.delete(runId);
          }
        }
      }

      if (stopped) {
        break;
      }

      await delay(2000);
    }
  } finally {
    await app.close();
    process.removeListener("SIGINT", handleStop);
    process.removeListener("SIGTERM", handleStop);
  }
}

async function watchSyncMonitor(
  options: {
    page?: string;
    windowHours: number;
    intervalSeconds: number;
  },
) {
  const app = await createAppContext();
  let stopped = false;
  const handleStop = () => {
    stopped = true;
  };

  process.once("SIGINT", handleStop);
  process.once("SIGTERM", handleStop);

  try {
    while (!stopped) {
      const snapshot = await getSyncMonitorSnapshot(app, {
        ...(options.page === undefined ? {} : { pageLabel: options.page }),
        windowHours: options.windowHours,
      });

      if (process.stdout.isTTY) {
        process.stdout.write("\u001bc");
        console.log(renderSyncMonitor(snapshot));
      } else {
        console.log(renderSyncMonitor(snapshot));
        console.log("");
      }

      if (stopped) {
        break;
      }

      await delay(Math.max(1, options.intervalSeconds) * 1000);
    }
  } finally {
    await app.close();
    process.removeListener("SIGINT", handleStop);
    process.removeListener("SIGTERM", handleStop);
  }
}

/** Everything on standard input, as UTF-8 (`--from-file -`). */
async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function auditContext() {
  return {
    source: "cli",
    actorUserId: null,
  };
}

/** A CLI config write has no user, so its note is what explains it: required, not
 *  blank, and marked, because a config_audit_log row has no source column of its own. */
function requireCliConfigNote(note: string) {
  const trimmed = note.trim();
  if (trimmed.length === 0) {
    throw new Error("--note must say why the value changes");
  }
  return `[cli] ${trimmed}`;
}

function formatConfigValue(value: ConfigOverrideValue | null) {
  if (value === null) {
    return "(unset)";
  }
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function describeError(error: unknown) {
  return redactSensitiveText(error instanceof Error ? error.message : String(error));
}

// PgBoss extends EventEmitter: without a listener an 'error' event throws and
// kills the CLI mid-operation, skipping the try/finally cleanup (audit B8).
function attachCliPgBossErrorLogger(boss: PgBoss) {
  boss.on("error", (error) => {
    console.error(`pg-boss error: ${describeError(error)}`);
  });
}

async function queueInitialFullSyncAfterPageCreate(
  databaseUrl: string,
  app: Awaited<ReturnType<typeof createAppContext>>,
  pageLabel: string,
) {
  const boss = new PgBoss({ connectionString: databaseUrl });
  attachCliPgBossErrorLogger(boss);

  try {
    await boss.start();
    await ensureSyncQueues(boss);
    await requestPageSync(app, boss, {
      pageLabel,
      scope: "all",
      reason: "onboarding",
    });
  } catch (error) {
    throw new Error(
      `Page "${pageLabel}" was created, but the automatic sync could not be queued: ${describeError(error)}`,
      { cause: error },
    );
  } finally {
    await boss.stop().catch(() => undefined);
  }
}

async function queuePlannerRecovery(
  databaseUrl: string,
) {
  const boss = new PgBoss({ connectionString: databaseUrl });
  attachCliPgBossErrorLogger(boss);

  try {
    await boss.start();
    await ensureSyncQueues(boss);
    return await sendSyncPlannerWakeup(boss);
  } finally {
    await boss.stop().catch(() => undefined);
  }
}

const revenueLabels: Record<TransactionType, string> = {
  subscription: "Subscriptions",
  tip: "Tips",
  message_purchase: "Messages",
  post_purchase: "Posts",
  stream_tip: "Streams",
  chargeback: "Chargebacks",
  refund: "Refunds",
  payout_reversal: "Payout reversals",
  other: "Other",
};

function printRevenueTotals(
  totals: Map<TransactionType, bigint>,
  summary: {
    revenueMills: number;
    adjustmentMills: number;
    unclassifiedMills: number;
    netEarningsMills: number;
  },
  period: string,
) {
  console.log(`${period} revenue summary:`);
  console.log(`  Revenue: ${formatUsdFromMills(millsFromInteger(summary.revenueMills))}`);
  console.log(`  Adjustments: ${formatUsdFromMills(millsFromInteger(summary.adjustmentMills))}`);
  console.log(`  Unclassified: ${formatUsdFromMills(millsFromInteger(summary.unclassifiedMills))}`);
  console.log(`  Net earnings: ${formatUsdFromMills(millsFromInteger(summary.netEarningsMills))}`);
  for (const [type, label] of Object.entries(revenueLabels) as Array<[TransactionType, string]>) {
    const total = totals.get(type) ?? 0n;
    if (total === 0n) {
      continue;
    }
    console.log(`  ${label}: ${formatUsdFromMills(total)}`);
  }
}

function printOfapiTransactionsBackfillResult(result: OfapiTransactionsBackfillResult) {
  console.log(`OFAPI transactions backfill (${result.mode})`);
  console.log(`Window: ${result.from.toISOString()} -> ${result.to?.toISOString() ?? "open"}`);

  for (const page of result.pages) {
    console.log("");
    console.log(`Page: ${page.pageLabel}`);
    console.log(`  status=${page.status}${page.reason ? ` reason=${page.reason}` : ""}`);
    console.log(`  page_id=${page.pageId ?? ""} ofapi_account_id=${page.ofapiAccountId ?? ""}`);
    console.log(
      `  has_credentials=${page.hasCredentials} active_non_ofapi_transactions=${page.activeNonOfapiTransactions}`,
    );
    console.log(
      `  api_pages=${page.apiPages} raw_rows=${page.rawRows} normalized_rows=${page.normalizedRows} skipped_rows=${page.skippedRows} written_rows=${page.writtenRows}`
        + (page.paginationStopReason && page.paginationStopReason !== "completed"
          ? ` pagination=${page.paginationStopReason}`
          : ""),
    );
    console.log(
      `  occurred_at=${page.minOccurredAt?.toISOString() ?? ""}..${page.maxOccurredAt?.toISOString() ?? ""}`,
    );
    console.log(
      `  webhook_overlap=${page.overlap.matched}/${page.overlap.checked}`
        + ` (${page.overlap.matchRate === null ? "n/a" : `${(page.overlap.matchRate * 100).toFixed(1)}%`})`,
    );

    const typeRows = Object.entries(page.typeHistogram)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([type, count]) => [type, count]);
    if (typeRows.length > 0) {
      console.log("  type histogram:");
      printRows(["type", "count"], typeRows);
    }

    const skippedRows = Object.entries(page.skippedReasons)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([reason, count]) => [reason, count]);
    if (skippedRows.length > 0) {
      console.log("  skipped rows:");
      printRows(["reason", "count"], skippedRows);
    }

    if (page.months.length > 0) {
      console.log("  months:");
      printRows(
        ["month", "rows", "gross", "net"],
        page.months.map((month) => [
          month.month,
          month.rows,
          formatUsdFromMills(month.grossAmountMills),
          formatUsdFromMills(month.creatorNetAmountMills),
        ]),
      );
    }
  }

  if (result.pages.some((page) => page.paginationStopReason === "budget_exhausted")) {
    console.log("");
    console.log(
      "Day credit budget exhausted (ofapiMirrorGlobalDailyCreditBudget) — coverage above is"
        + " partial. Re-run the same window after the UTC-day rollover to resume;"
        + " re-runs converge (upserts add no duplicate rows).",
    );
  }
}

/**
 * The month instants an `events:replay --from/--to` window can aim a
 * provider-dated append at. One instant per month start in the window, which is
 * all the census needs: it name-matches domain_events_YYYY_MM and passes
 * everything outside 2026-2030 through. An open-ended window is anchored at the
 * other bound; a window with neither bound is not checked here at all — the
 * engine gate inside runCanonicalization still covers it.
 */
export function replayWindowMonths(from: Date | null, to: Date | null): Date[] {
  const start = from ?? to;
  const end = to ?? from;
  if (start === null || end === null) {
    return [];
  }
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return [];
  }
  const months: Date[] = [];
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const limit = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  // 120 months of guard rail: a nonsense window must not build an endless list.
  for (let index = 0; cursor <= limit && index < 120; index += 1) {
    months.push(new Date(cursor));
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

export function buildProgram() {
  const program = new Command();

  program.name("pnpm cli");
  // An option belongs to the command it follows. Without this the root hands
  // every option after the first unknown one to the first-level command, so
  // `sync` (which has its own `--page`) would swallow the `--page` of
  // `sync page mode|pause|resume|override|status`, `sync why` and
  // `sync ownership confirm-stopped`. No other group declares options, and
  // the subcommands created below inherit the setting.
  program.enablePositionalOptions();

  const model = program.command("model");

  model
    .command("add")
    .requiredOption("--slug <slug>")
    .requiredOption("--name <name>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const created = await createModel(app.db, {
          slug: options.slug,
          name: options.name,
        });
        console.log(`Created model ${created.slug} (${created.id})`);
      } finally {
        await app.close();
      }
    });

  model
    .command("list")
    .action(async () => {
      const app = await createAppContext();
      try {
        const rows = await listModels(app);
        printRows(
          ["slug", "name", "page_count"],
          rows.map((row) => [row.slug, row.name, row.page_count]),
        );
      } finally {
        await app.close();
      }
    });

  model
    .command("revenue")
    .requiredOption("--slug <slug>")
    .requiredOption("--period <period>")
    .option("--from <from>")
    .option("--to <to>")
    .action(async (options) => {
      const period = parsePeriod(options.period);
      const custom = period === "custom"
        ? requireCustomPeriod(options.from, options.to)
        : undefined;
      const app = await createAppContext();
      try {
        const revenue = await getModelRevenueReport(app, options.slug, {
          period,
          ...(custom === undefined ? {} : { custom: custom }),
        });
        const totals = new Map(
          revenue.breakdown.map((row) => [row.canonicalType, millsFromInteger(row.netAmountMills)]),
        );

        console.log(`Model: ${revenue.model.name} (${revenue.model.slug})`);
        printRevenueTotals(totals, {
          revenueMills: revenue.revenueMills,
          adjustmentMills: revenue.adjustmentMills,
          unclassifiedMills: revenue.unclassifiedMills,
          netEarningsMills: revenue.netEarningsMills,
        }, period);
        for (const page of revenue.pages) {
          console.log(
            `  ${page.pageLabel}: ${formatUsdFromMills(millsFromInteger(page.netEarningsMills))}`,
          );
        }
      } finally {
        await app.close();
      }
    });

  const agent = program.command("agent");
  const agentHydration = agent.command("hydration");

  agentHydration
    .command("list")
    .description(
      "Slice C: the owner approval queue. Prints requestRef, rowVersion and "
        + "coverageFingerprint as JSON — the three values `agent hydration decide` needs.",
    )
    .option("--state <state>", "requested | approved | dispatching | completed | ...")
    .option("--limit <n>", "rows to print", parsePositiveInt, 50)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { listAgentHydrationRequests } = await import("@agency_hub_core/db");
        const { rows } = await listAgentHydrationRequests(app.db, {
          ...(options.state === undefined
            ? {}
            : { states: [options.state as "requested"] }),
          limit: options.limit as number,
        });
        const { toWireHydrationRequest } = await import("./modules/agent-read/index.ts");
        console.log(JSON.stringify(rows.map(toWireHydrationRequest), null, 2));
      } finally {
        await app.close();
      }
    });

  agentHydration
    .command("decide")
    .description(
      "Slice C: approve or reject one hydration request. Runs the SAME code path as the "
        + "dashboard (CAS on --expected-version, staleness check on --coverage-fingerprint, "
        + "the #158 mark-read consent rule) — this is a second client, not a second "
        + "implementation.",
    )
    .requiredOption("--request <uuid>", "requestRef from `agent hydration list`")
    .requiredOption("--decision <decision>", "approve | reject")
    .requiredOption("--expected-version <n>", "rowVersion the decision was formed against", (value: string) => {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new InvalidArgumentError("Expected a non-negative integer");
      }
      return parsed;
    })
    .requiredOption("--coverage-fingerprint <sha256>", "the fingerprint that was SHOWN to you")
    // All three are REQUIRED on an approval (the shared decision schema refuses
    // otherwise): the OnlyFans capture lane cannot schedule a job missing any of
    // them, and one approval buys exactly one attempt.
    .option("--max-calls <n>", "hard cap on vendor calls (required to approve)", parsePositiveInt)
    .option("--max-credits <n>", "hard cap on OFAPI credits (required to approve)", parsePositiveInt)
    .option("--max-pages <n>", "hard cap on vendor pages (required to approve)", parsePositiveInt)
    .option("--max-items <n>", "hard cap on accepted items", parsePositiveInt)
    .option("--expires-in-hours <n>", "how long the approval stays executable", parsePositiveInt, 24)
    .option(
      "--allow-mark-read",
      "#158: consent to the vendor read marking the thread READ on the platform",
    )
    .option("--no-allow-mark-read", "refuse the mark-read side effect (approval must state it)")
    .option("--reason <text>", "required on a rejection")
    .option("--as-user-id <id>", "immutable owner user ID to attribute the decision to", parseUserId)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const decision = options.decision as string;
        if (decision !== "approve" && decision !== "reject") {
          throw new Error(`--decision must be approve or reject, received "${decision}"`);
        }
        const { listUsers } = await import("@agency_hub_core/db");
        // The decision is attributed to a REAL owner: the audit row and the
        // event journal both name a person, never "the CLI".
        const actor = options.asUserId
          ? await findUserById(app.db, options.asUserId as number)
          : (await listUsers(app.db)).find((user) => user.role === "owner" && user.disabledAt === null);
        if (!actor || actor.role !== "owner" || actor.disabledAt !== null || actor.deletedAt !== null) {
          throw new Error("A hydration decision needs an owner user; pass --as-user-id <id>");
        }
        const { applyHydrationDecision, toWireHydrationRequest } = await import(
          "./modules/agent-read/index.ts"
        );
        const outcome = await applyHydrationDecision(app, {
          requestRef: options.request as string,
          actorUserId: actor.id,
          body: {
            decision,
            expectedVersion: options.expectedVersion as number,
            coverageFingerprint: options.coverageFingerprint as string,
            idempotencyKey: randomUUID(),
            ...(decision === "approve"
              ? {
                expiresAt: new Date(
                  Date.now() + (options.expiresInHours as number) * 60 * 60 * 1000,
                ).toISOString(),
                allowMarkReadSideEffect: options.allowMarkRead === true,
              }
              : {}),
            ...(options.maxCalls === undefined ? {} : { maxCalls: options.maxCalls as number }),
            ...(options.maxCredits === undefined
              ? {}
              : { maxCredits: options.maxCredits as number }),
            ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages as number }),
            ...(options.maxItems === undefined ? {} : { maxItems: options.maxItems as number }),
            ...(options.reason === undefined ? {} : { reason: options.reason as string }),
          },
        });
        console.log(JSON.stringify({
          disposition: outcome.disposition,
          request: toWireHydrationRequest(outcome.request),
        }, null, 2));
      } finally {
        await app.close();
      }
    });

  const page = program.command("page");
  const pageAdd = page.command("add");
  const sync = program.command("sync");
  sync.enablePositionalOptions();
  // Fansly Sync Engine (design §7.6): sync page mode|pause|resume|override|status,
  // sync why, sync probe, sync work list|requeue|enqueue (step 3 §3.2),
  // sync ownership status|confirm-stopped.
  registerSyncEngineCommands(sync);
  const queue = program.command("queue");
  const telegram = program.command("telegram");
  const serviceEgress = program.command("service-egress");

  // -------------------------------------------------------------------------
  // G5 slice 3c-2 — the historical rewrite.
  //
  // FOUR COMMANDS, NO SCHEDULE, NO CONFIG FLAG. Every one of them is an
  // owner-initiated act with the erasure's governance: dry-run is the default,
  // `--execute` opts in, the destructive ones also demand `--confirm <exact
  // name>`, and every real run leaves a tombstone in `capture_rewrite_runs`.
  // A schedule was never on the table — this walks tens of GB on a box whose
  // free space is the reason the project exists, and it must run with someone
  // watching. The ritual is docs/runbooks/capture-historical-rewrite.md.
  program
    .command("capture:backfill")
    .description(
      "G5 3c-2: put HISTORICAL capture bodies in the content-addressed catalog and stamp each "
        + "row with its address (dry-run default)",
    )
    .requiredOption("--table <table>", "observations | sync_raw_payloads")
    .option("--month <YYYY-MM>", "observations only: which monthly partition (required there)")
    .option("--batch <n>", "rows per keyset page", parsePositiveInt, 200)
    .option("--pause-ms <n>", "pause between pages", parseNonnegativeInt, 250)
    .option("--limit <n>", "stop after this many pages (0 = until the scope is done)", parseNonnegativeInt, 0)
    .option("--execute", "actually write (default is a dry-run census)")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { parseCaptureRewriteScope } = await import("./services/capture-rewrite/scope.ts");
        const { runCaptureBackfill } = await import("./services/capture-rewrite/index.ts");
        const scope = parseCaptureRewriteScope({ table: options.table, month: options.month });
        const result = await runCaptureBackfill(app, {
          scope,
          dryRun: !options.execute,
          batch: options.batch,
          pauseMs: options.pauseMs,
          maxBatches: options.limit,
        });
        console.log(JSON.stringify(result, null, 2));
        if (result.forecast !== null) {
          // #239: the gate says whether this step MAY run; the forecast says
          // whether finishing is worth starting. July learned the difference
          // the expensive way.
          console.log(`\n${result.forecast.line}`);
        }
        if (result.headroom !== null) {
          console.log(`headroom: ${result.headroom.reason}`);
        }
        if (result.dryRun) {
          console.log(
            `\nDRY RUN — nothing written. ${result.census.unreferencedWithBody} row(s) in `
              + `${result.relation} carry a body and no reference.\nTo execute:\n`
              + `  capture:backfill --table ${scope.table}`
              + `${scope.month === null ? "" : ` --month ${scope.month}`} --execute`,
          );
        } else {
          console.log(
            `\nreferenced ${result.referenced} (deduped ${result.deduped}), codec-refused `
              + `${result.codecRefused}, raced ${result.raced}, in ${result.batches} batches; `
              + `stopped: ${result.stoppedBecause}`,
          );
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("capture:verify-backfill")
    .description(
      "G5 3c-2: prove a scope is safe to reclaim — every row referenced, every reference "
        + "resolving, bodies identical on a random sample. Writes only its own verdict",
    )
    .requiredOption("--table <table>", "observations | sync_raw_payloads")
    .option("--month <YYYY-MM>", "observations only")
    .option("--sample <n>", "bodies to compare octet-for-octet", parseNonnegativeInt, 500)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { parseCaptureRewriteScope } = await import("./services/capture-rewrite/scope.ts");
        const { runCaptureVerifyBackfill } = await import("./services/capture-rewrite/index.ts");
        const scope = parseCaptureRewriteScope({ table: options.table, month: options.month });
        const result = await runCaptureVerifyBackfill(app, { scope, sample: options.sample });
        console.log(JSON.stringify(result, null, 2));
        console.log(
          `\nVERDICT ${result.verdict.toUpperCase()} for ${result.scopeRef}: `
            + `${result.census.rows} rows, ${result.census.referenced} referenced, `
            + `${result.provedCodecRefused} proved codec-refused, `
            + `${result.unexplainedUnreferenced} unexplained, ${result.danglingRefs} dangling; `
            + `sample ${result.sample.matched}/${result.sample.compared} matched`,
        );
        for (const refusal of result.refusals) {
          console.log(`  REFUSED: ${refusal}`);
        }
        if (result.verdict !== "ok") {
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("capture:verify-engine-cas")
    .description(
      "Disk plan phase 3: prove every Sync Engine capture with a hot_zstd catalog copy in a window — the raw "
        + "frame against its object and the inline body, and the payload seam's read. Read-only unless "
        + "--auto-disable; exit 1 on any mismatch, corrupt or missing body, seam fallback or seam read error",
    )
    .option("--hours <n>", "window: this many hours before --until", parseStrictPositiveInt, 24)
    .option("--since <iso>", "window start (overrides --hours)")
    .option("--until <iso>", "window end (default now)")
    .option("--page-id <n>", "only this page (platform_accounts id)", parseStrictPositiveInt)
    .option("--batch <n>", "rows per keyset page (1..200)", parseStrictPositiveInt, 50)
    .option(
      "--auto-disable",
      "when a body is proved wrong set captureEngineCasMode to off (audited); without --page-id also open/resolve "
        + "the incident",
    )
    .option("--json", "print the whole report as JSON only")
    .action(async (options: {
      hours: number;
      since?: string;
      until?: string;
      pageId?: number;
      batch: number;
      autoDisable?: boolean;
      json?: boolean;
    }) => {
      const {
        CAPTURE_ENGINE_CAS_VERIFY_MAX_BATCH,
        captureEngineCasVerifyFailures,
        captureEngineCasVerifyProved,
        captureEngineCasVerifyWindow,
        runCaptureEngineCasVerify,
      } = await import("./services/capture-engine-cas-verify.ts");
      if (options.batch > CAPTURE_ENGINE_CAS_VERIFY_MAX_BATCH) {
        throw new Error(`--batch must be at most ${CAPTURE_ENGINE_CAS_VERIFY_MAX_BATCH}, received ${options.batch}`);
      }
      const window = captureEngineCasVerifyWindow({ hours: options.hours, since: options.since, until: options.until });
      const app = await createAppContext();
      try {
        const result = await runCaptureEngineCasVerify(app, {
          ...window,
          pageId: options.pageId ?? null,
          batch: options.batch,
          autoDisable: options.autoDisable === true,
          // The incident is the whole agency's: a run of one page never opens or resolves it.
          notifyIncident: options.autoDisable === true && options.pageId === undefined,
        });
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          const o = result.overall;
          const w = result.writerMetrics;
          console.log(`window ${result.window.from} .. ${result.window.to}${result.pageId === null ? "" : `, page ${result.pageId}`}`);
          console.log(
            `in scope ${o.totalInScope}: inline-only ${o.inlineOnly}, hot jsonb ${o.hotJson}, hot_zstd matched `
              + `${o.hotZstdMatched}, pointer-only proved ${o.pointerOnlyProved}; mismatch ${o.hotZstdMismatch}, `
              + `corrupt ${o.hotZstdCorrupt}, missing ${o.hotZstdMissing}, seam fallbacks ${o.serveFellBackHotZstd}, `
              + `seam read errors ${o.seamReadErrors}`,
          );
          const refusedReasons = Object.entries(w.refusedBy).map(([k, v]) => `${k}=${v}`).join(", ");
          const roleFallbacks = Object.entries(result.processFallbacksByRole).map(([k, v]) => `${k}=${v}`).join(", ");
          const roleCatalogFailures = Object.entries(result.processCatalogFailuresByRole)
            .map(([k, v]) => `${k}=${v}`).join(", ");
          const fallbacksLabel = result.processFallbacksCounted
            ? "cross-process fallbacks"
            : "cross-process fallbacks (all pages, not counted in a --page-id run)";
          console.log(
            `writer metrics: stored_zstd ${w.storedZstd}, deduped_hot ${w.dedupedHot}, refused ${w.refusedInline}`
              + `${refusedReasons ? ` (${refusedReasons})` : ""}, failed ${w.failedInline}, ref_vanished ${w.refVanished}`
              + `${roleFallbacks ? `; ${fallbacksLabel}: ${roleFallbacks}` : ""}`
              + `${roleCatalogFailures ? `; cross-process catalog read failures (diagnostic): ${roleCatalogFailures}` : ""}`,
          );
          for (const [pageId, counts] of Object.entries(result.perPage)) {
            const failures = captureEngineCasVerifyFailures(counts);
            console.log(
              `  page ${pageId}: ${counts.totalInScope} rows, ${captureEngineCasVerifyProved(counts)} proved, `
                + `${counts.inlineOnly} inline-only${failures > 0 ? `, ${failures} failed` : ""}`,
            );
          }
          for (const [kind, counts] of Object.entries(result.perKind)) {
            if (counts.totalInScope === 0) continue;
            const failures = captureEngineCasVerifyFailures(counts);
            console.log(
              `  kind ${kind}: ${counts.totalInScope} rows, ${captureEngineCasVerifyProved(counts)} proved, `
                + `${counts.inlineOnly} inline-only${failures > 0 ? `, ${failures} failed` : ""}`,
            );
          }
          for (const sample of result.samples) {
            console.log(`  ${sample.problem}: observation ${sample.observationId} (${sample.kind}, page ${sample.pageId})`
              + `${sample.detail === null ? "" : ` — ${sample.detail}`}`);
          }
          console.log(`\nVERDICT ${result.verdict.toUpperCase()} (mode ${result.modeBefore ?? "unknown"}`
            + `${result.autoDisabled ? ", now set to off" : ""})`);
        }
        if (result.verdict !== "ok") {
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("capture:reclaim")
    .description(
      "G5 3c-2: return the space. observations: --phase shadow then --phase swap. "
        + "sync_raw_payloads: --phase null-bodies then --phase vacuum-full (writers must be down)",
    )
    .requiredOption("--table <table>", "observations | sync_raw_payloads")
    .option("--month <YYYY-MM>", "observations only")
    .requiredOption("--phase <phase>", "shadow | swap | null-bodies | vacuum-full")
    .option("--batch <n>", "rows per page for the copying/updating phases", parsePositiveInt, 2000)
    .option("--pause-ms <n>", "pause between pages", parseNonnegativeInt, 250)
    .option("--lock-timeout-ms <n>", "how long the swap may WAIT for its lock", parsePositiveInt, 3000)
    .option(
      "--assume-free-bytes <n>",
      "DRY-RUN DRILL ONLY: evaluate the headroom law against this figure instead of measuring "
        + "the volume. Rejected together with --execute",
      parseNonnegativeInt,
    )
    .option("--execute", "actually act (default is a dry-run precondition report)")
    .option("--confirm <name>", "swap/vacuum-full: the exact relation name")
    .action(async (options) => {
      // #223: THE DRILL SEAM MAY NOT ANSWER FOR THE REAL GATE, and the check
      // is here — before the app context, before a single query — because the
      // combination is not a bad run, it is a category error. `--assume-free-
      // bytes` exists so an owner staring at a refusal can ask "how much would
      // I have to free up"; passing it to an EXECUTING run replaces the one
      // measurement standing between a nearly-full volume and a `VACUUM FULL`
      // with a number somebody typed. The flag was already journaled in the
      // tombstone, which records the bypass but does not prevent it.
      if (options.assumeFreeBytes !== undefined && options.execute) {
        throw new InvalidArgumentError(
          "--assume-free-bytes is a DRY-RUN drill and cannot be combined with --execute: an "
            + "executed run's headroom gate must read the real volume. Drop --execute to model "
            + "a hypothetical, or free the space and run for real.",
        );
      }
      const app = await createAppContext();
      try {
        const { parseCaptureRewriteScope } = await import("./services/capture-rewrite/scope.ts");
        const { runCaptureReclaim } = await import("./services/capture-rewrite/reclaim.ts");
        const scope = parseCaptureRewriteScope({ table: options.table, month: options.month });
        const result = await runCaptureReclaim(app, {
          scope,
          phase: options.phase,
          dryRun: !options.execute,
          confirm: options.confirm,
          batch: options.batch,
          pauseMs: options.pauseMs,
          lockTimeoutMs: options.lockTimeoutMs,
          ...(options.assumeFreeBytes === undefined
            ? {}
            : { freeBytesOverride: options.assumeFreeBytes }),
        });
        console.log(JSON.stringify(result, null, 2));
        console.log(
          `\n${result.dryRun ? "DRY RUN — " : ""}${result.phase} on ${result.scopeRef}: `
            + `${result.verdict.toUpperCase()}`,
        );
        for (const refusal of result.refusals) {
          console.log(`  REFUSED: ${refusal}`);
        }
        if (result.verdict !== "ok") {
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("capture:drop-parked")
    .description(
      "G5 3c-2: DESTROY one superseded partition parked by a swap. The only command in the "
        + "slice that deletes anything, and it can reach nothing outside capture_pending_drop",
    )
    .option("--list", "print the parking schema inventory and exit")
    .option("--relation <name>", "the exact parked relation name")
    .option("--min-grace-hours <n>", "how long it must have been parked", parseNonnegativeInt, 24)
    .option("--execute", "actually drop (default is a dry-run report)")
    .option("--confirm <name>", "must equal --relation exactly")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { listCaptureParkedRelations, runCaptureDropParked } = await import(
          "./services/capture-rewrite/reclaim.ts"
        );
        if (options.list || !options.relation) {
          const parked = await listCaptureParkedRelations(app);
          console.log(JSON.stringify(parked, null, 2));
          if (!options.list) {
            console.log("\n--relation is required to drop anything.");
            process.exitCode = 1;
          }
          return;
        }
        const result = await runCaptureDropParked(app, {
          relation: options.relation,
          confirm: options.confirm,
          dryRun: !options.execute,
          minGraceHours: options.minGraceHours,
        });
        console.log(JSON.stringify(result, null, 2));
        if (result.dryRun && result.verdict === "ok") {
          console.log(
            `\nDRY RUN — nothing destroyed. To execute:\n  capture:drop-parked `
              + `--relation ${options.relation} --execute --confirm '${options.relation}'`,
          );
        }
        for (const refusal of result.refusals) {
          console.log(`  REFUSED: ${refusal}`);
        }
        if (result.verdict !== "ok") {
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("ai:provider-sync")
    .description("Read Anthropic's usage and cost reports (Admin API, ANTHROPIC_ADMIN_KEYS) for the reconciliation")
    .option("--days <n>", "UTC days back, today included (1-31)", "8")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { syncAiProviderReports } = await import("./services/ai-provider-reports.ts");
        if ((app.config.anthropicAdminKeys ?? []).length === 0) {
          console.log("ANTHROPIC_ADMIN_KEYS is not set: nothing to read");
          return;
        }
        const results = await syncAiProviderReports(app, { days: Number(options.days) });
        for (const result of results) {
          console.log(
            `${result.labels.join(",")}: ${result.error
              ? `failed: ${result.error}`
              : `org ${result.orgId} days=${result.days} costLines=${result.costLines} usageLines=${result.usageLines}`}`,
          );
        }
        if (results.some((result) => result.error)) {
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("ai:provider-import-csv")
    .description("Import an organization's Cost CSV (Anthropic console) for the reconciliation; its days replace Hub's")
    .requiredOption("--account <label>", "the Anthropic account whose key's organization the file is")
    .requiredOption("--file <path>", "the CSV exported from the console's Cost page")
    .option("--hub-key <apikey_id...>", "keys that are this account's (otherwise the key named hub is, unless decided before)")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { readFile } = await import("node:fs/promises");
        const { basename } = await import("node:path");
        const { importAnthropicCostCsv } = await import("./services/ai-provider-csv-import.ts");
        const file = options.file as string;
        const result = await importAnthropicCostCsv(app, {
          account: { label: options.account as string },
          csv: await readFile(file, "utf8"),
          fileName: basename(file),
          hubKeyIds: (options.hubKey as string[] | undefined) ?? [],
          source: "cli",
        });
        const usd = (microUsd: number) => `$${(microUsd / 1_000_000).toFixed(2)}`;
        console.log(`import #${result.importId}: ${result.label} org ${result.orgId}, ${result.periodFrom}..${result.periodTo} (${result.days} days), ${usd(result.microUsd)}`);
        for (const key of result.keys) {
          const whose = key.apiKeyId === null ? "console" : key.accountId === result.accountId ? `${result.label} (${key.source})` : `not Hub (${key.source})`;
          console.log(`  ${key.name ?? "?"} ${key.apiKeyId ?? ""} ${usd(key.microUsd)} → ${whose}`);
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("ai:personas-seed")
    .description("Create missing bundled personas without changing existing owner content")
    .action(async () => {
      const app = await createAppContext();
      try {
        const { createBundledPersonalities } = await import("./modules/ai/index.ts");
        const { seedBundledAiPersona } = await import("@agency_hub_core/db");
        for (const persona of createBundledPersonalities()) {
          if (persona.builtinVersion === undefined) {
            throw new Error(`Bundled persona ${persona.id} is missing builtinVersion`);
          }
          const result = await seedBundledAiPersona(app.db, {
            key: persona.id,
            displayName: persona.name,
            systemBlock: persona.content,
            bundledVersion: persona.builtinVersion,
          });
          console.log(
            `seeded ${result.persona.key} (${result.persona.displayName}); action=${result.action}; version=${result.persona.revision}`,
          );
        }
      } finally {
        await app.close();
      }
    });

  // Hi's openers (0320) and the persona's text for the operator: the writes
  // the owner's dashboard makes, audited under the CLI's source.
  program
    .command("ai:openers-list")
    .description("List a persona's Hi openers and how fans answered each one")
    .requiredOption("--persona <key>", "persona key")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { listPersonaOpeners } = await import("./modules/ai/opener-admin.ts");
        const { openers } = await listPersonaOpeners(app, options.persona as string);
        for (const opener of openers) {
          const all = opener.outcomes.all;
          const hours = opener.hours === null ? "" : ` ${opener.hours.from}-${opener.hours.to} ${opener.hours.timeZone}`;
          console.log(
            `#${opener.id} ${opener.enabled ? "on" : "off"} ${opener.audience}${hours}`
              + ` sent=${all.sent} replied=${all.replied}/${all.matured} talked=${all.talked} paid=${all.paid}/${all.maturedPaid}`
              + ` payers=${all.payers} gross=${formatUsdFromMills(all.payersGrossMills)} top=${formatUsdFromMills(all.topPayerGrossMills)}`
              + `\n    ${opener.body}`,
          );
        }
      } finally {
        await app.close();
      }
    });

  // The page profile (0337) out of the `/account/me` answers already in the
  // journal: the same apply as the hourly poll, idempotent. Fansly is not asked.
  program
    .command("fansly:profile-backfill")
    .description("Build the Fansly page profile (versions, daily counters) from the journaled /account/me answers")
    .option("--page <label>", "one page (default: every Fansly page)")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { sql } = await import("drizzle-orm");
        const { backfillFanslyPageProfile } = await import("./services/fansly-page-profile-backfill.ts");
        const label = options.page as string | undefined;
        const pages = await app.db.execute<{ id: string; label: string }>(sql`
          select id::text as id, label from pages
           where platform = 'fansly' and external_page_id is not null
             and (${label ?? null}::text is null or label = ${label ?? null})
           order by id
        `);
        if (pages.rows.length === 0) throw new Error(label === undefined ? "no Fansly pages" : `no Fansly page "${label}"`);
        for (const page of pages.rows) {
          const result = await backfillFanslyPageProfile(app, { pageId: Number(page.id) });
          console.log(`${page.label}: read ${result.read}, applied ${result.applied}, skipped ${result.skipped}`);
        }
      } finally {
        await app.close();
      }
    });

  // The owner's AI spend analytics for an agent's terminal: what the money
  // went to, by every cut the dashboard shows. Reads Hub's ledger only.
  program
    .command("ai:spend")
    .description("AI spend by feature, model, effort, window, chatter, page, key and branch (Hub's ledger)")
    .option("--from <date>", "first Moscow day, YYYY-MM-DD (default: yesterday)")
    .option("--to <date>", "last Moscow day, YYYY-MM-DD (default: --from)")
    .option("--json", "the whole report as JSON")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { MOSCOW_TIME_ZONE, previousBusinessDate, toBusinessDate } = await import("@agency_hub_core/shared");
        const { formatAiSpendReport, getAdminAiSpendReport } = await import("./services/ai-spend-report.ts");
        const yesterday = previousBusinessDate(toBusinessDate(new Date(), MOSCOW_TIME_ZONE));
        const from = (options.from as string | undefined) ?? yesterday;
        const to = (options.to as string | undefined) ?? from;
        const report = await getAdminAiSpendReport(app, { from, to });
        console.log(options.json ? JSON.stringify(report, null, 2) : formatAiSpendReport(report));
      } finally {
        await app.close();
      }
    });

  // «Регистрация» on OnlyFans: the registration days OnlyFans already told, from the archive onto the fans Hub holds
  // none for (services/onlyfans-registration-backfill.ts). The database alone: no application bootstrap (no provider
  // preflight, no accounting writes). A dry-run by default, its sessions read-only in the database itself; every
  // statement capped at 30 s; counts only, and a failure prints its step and SQLSTATE, never the database's message.
  program
    .command("onlyfans:registration-backfill")
    .description("Fill fans' OnlyFans registration day (joinDate) from the archive; dry-run by default")
    .option("--apply", "write the days (default: a read-only count)")
    .option("--chunk <n>", "rows one read takes", parsePositiveInt, 200)
    .action(async (options) => {
      const apply = options.apply === true;
      const config = loadConfig();
      const pool = createPool(config.databaseUrl, {
        applicationName: "onlyfans-registration-backfill",
        readOnly: !apply,
        timeouts: {
          connectionTimeoutMillis: 10_000,
          statementTimeoutMs: 30_000,
          lockTimeoutMs: 5_000,
          idleInTransactionSessionTimeoutMs: 60_000,
        },
      });
      const app = { db: createDb(pool) };
      try {
        const { formatOnlyfansRegistrationBackfill, runOnlyfansRegistrationBackfill } = await import(
          "./services/onlyfans-registration-backfill.ts"
        );
        const summary = await runOnlyfansRegistrationBackfill(app, { apply, chunk: options.chunk as number });
        console.log(formatOnlyfansRegistrationBackfill(summary));
        if (summary.refused) process.exitCode = 1;
      } catch (error) {
        const { formatOnlyfansRegistrationBackfillError } = await import("./services/onlyfans-registration-backfill.ts");
        console.error(formatOnlyfansRegistrationBackfillError(error));
        process.exitCode = 1;
      } finally {
        await pool.end();
      }
    });

  program.command("source-fans:access")
    .description("Grant or revoke Workboard access to one reviewed source only. Preview unless --apply.")
    .argument("<action>", "grant | revoke")
    .requiredOption("--user-id <id>", "Immutable chatter login id", parseUserId)
    .requiredOption("--person <code>", "Registry code of the person behind the login")
    .requiredOption("--page <label>", "Expected page label")
    .requiredOption("--binding <id>", "Reviewed traffic binding id", parseStrictPositiveInt)
    .option("--apply", "Write and audit the change", false)
    .action(async (action: string, options: { userId: number; person: string; page: string; binding: number; apply: boolean }) => {
      if (action !== "grant" && action !== "revoke") throw new Error("Expected grant or revoke");
      const pool = createPool(loadConfig().databaseUrl, { applicationName: "source-fans-access", readOnly: !options.apply });
      try {
        const { setSourceAccess } = await import("@agency_hub_core/db");
        const result = await setSourceAccess(createDb(pool), { ...options, action, actor: trafficCliActor() });
        console.log(JSON.stringify(result));
      } finally {
        await pool.end();
      }
    });

  program.command("pulse:review")
    .description("Verify dated Pulse assessments from stdin. --apply appends those annotations without updating any queue.")
    .option("--apply", "Save validated historical assessments")
    .action(async (options: { apply?: boolean }) => {
      const input: unknown = JSON.parse(await readStdinText());
      const pool = createPool(loadConfig().databaseUrl, { applicationName: "pulse-review", readOnly: !options.apply });
      try {
        const { importPulseReviews } = await import("./services/fan-pulse-review.ts");
        console.log(JSON.stringify(await importPulseReviews(createDb(pool), input, !!options.apply)));
      } finally {
        await pool.end();
      }
    });

  program.command("source-fans:review")
    .description("Check a private batch of reviewed link members from stdin. --apply saves only the versioned annotations.")
    .option("--apply", "Import this batch after checking the binding, identities and evidence")
    .action(async (options: { apply?: boolean }) => {
      const input: unknown = JSON.parse(await readStdinText());
      const pool = createPool(loadConfig().databaseUrl, { applicationName: "source-fans-review", readOnly: !options.apply });
      try {
        const { importFanSourceReviews } = await import("./services/fan-sources.ts");
        console.log(JSON.stringify(await importFanSourceReviews(createDb(pool), input, !!options.apply)));
      } finally {
        await pool.end();
      }
    });

  // Model questionnaires from the agency site (POST /api/v1/model-applications).
  // Sensitive personal data: read on the server, never copied anywhere else.
  program
    .command("model-applications:list")
    .description("Model questionnaires from the agency site, newest first")
    .option("--limit <n>", "how many", parsePositiveInt, 20)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { listModelApplications } = await import("@agency_hub_core/db");
        const { formatModelApplicationList } = await import("./services/model-applications.ts");
        const rows = await listModelApplications(app.db, { limit: options.limit as number });
        console.log(formatModelApplicationList(rows));
      } finally {
        await app.close();
      }
    });

  program
    .command("model-applications:show")
    .description("One model questionnaire: every answer by section")
    .argument("<id>", "questionnaire id (№ in the Telegram notice)", parsePositiveInt)
    .option("--json", "the stored row as JSON")
    .action(async (id: number, options) => {
      const app = await createAppContext();
      try {
        const { getModelApplication } = await import("@agency_hub_core/db");
        const { formatModelApplication } = await import("./services/model-applications.ts");
        const row = await getModelApplication(app.db, id);
        if (!row) {
          throw new Error(`no model application ${id}`);
        }
        console.log(options.json ? JSON.stringify(row, null, 2) : formatModelApplication(row));
      } finally {
        await app.close();
      }
    });

  program
    .command("model-applications:live")
    .description("Questionnaire fillings active in the last 24 h, newest first: who, how far, status")
    .option("--show <session>", "one filling (its session uuid) with its latest answers snapshot")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { getModelApplicationSession, listRecentModelApplicationSessions } = await import("@agency_hub_core/db");
        const { formatModelApplicationSession, formatModelApplicationSessions } = await import(
          "./services/model-application-sessions.ts"
        );
        const now = new Date();
        if (options.show !== undefined) {
          const session = String(options.show);
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session)) {
            throw new Error(`--show takes a session uuid, received "${session}"`);
          }
          const detail = await getModelApplicationSession(app.db, session);
          if (!detail) {
            throw new Error(`no questionnaire filling ${session}`);
          }
          console.log(formatModelApplicationSession(detail, now));
          return;
        }
        const sessions = await listRecentModelApplicationSessions(app.db, {
          since: new Date(now.getTime() - 24 * 60 * 60_000),
          limit: 200,
        });
        console.log(formatModelApplicationSessions(sessions, now));
      } finally {
        await app.close();
      }
    });

  program
    .command("ai:openers-add")
    .description("Add a Hi opener to a persona")
    .requiredOption("--persona <key>", "persona key")
    .requiredOption("--text <text>", "the opener, one line")
    .option("--audience <audience>", "any | bare (only a fan with nothing to hook on)", "any")
    .option("--hours <from-to>", "hours of the day it may go out in, e.g. 10-22, or 18-3 across midnight")
    .option("--time-zone <zone>", "IANA zone of --hours, e.g. Europe/Warsaw")
    .action(async (options) => {
      let hours: { from: number; to: number; timeZone: string } | null = null;
      if (options.hours !== undefined || options.timeZone !== undefined) {
        const match = /^(\d{1,2})-(\d{1,2})$/.exec(String(options.hours ?? ""));
        if (!match || !options.timeZone) {
          throw new Error("--hours takes from-to (e.g. 10-22) together with --time-zone");
        }
        hours = { from: Number(match[1]), to: Number(match[2]), timeZone: String(options.timeZone) };
      }
      const parsed = adminAiPersonaOpenerCreateBodySchema.safeParse({
        body: options.text,
        audience: options.audience,
        hours,
      });
      if (!parsed.success) {
        throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
      }
      const app = await createAppContext();
      try {
        const { createPersonaOpener } = await import("./modules/ai/opener-admin.ts");
        const { openers } = await createPersonaOpener(app, auditContext(), options.persona as string, parsed.data);
        console.log(`added #${openers.at(-1)?.id} to ${options.persona as string}`);
      } finally {
        await app.close();
      }
    });

  program
    .command("ai:openers-set")
    .description("Switch a persona's Hi opener on or off")
    .requiredOption("--persona <key>", "persona key")
    .requiredOption("--id <id>", "opener id", parsePositiveInt)
    .requiredOption("--enabled <on|off>", "on | off")
    .action(async (options) => {
      if (options.enabled !== "on" && options.enabled !== "off") {
        throw new Error(`--enabled must be on or off, received "${options.enabled as string}"`);
      }
      const app = await createAppContext();
      try {
        const { setPersonaOpenerEnabled } = await import("./modules/ai/opener-admin.ts");
        await setPersonaOpenerEnabled(app, auditContext(), {
          personaKey: options.persona as string,
          id: options.id as number,
          enabled: options.enabled === "on",
        });
        console.log(`#${options.id as number} ${options.enabled as string}`);
      } finally {
        await app.close();
      }
    });

  // Chat Memory: read conversations again from their first message with the
  // current facts prompt (0322). The owner asks for it; the facts lane walks it
  // within the budget, a few conversations at a time, and gives each back to
  // the live lane when it is done.
  program
    .command("fan-facts:rebuild")
    .description("Rebuild the facts memory of the pages' conversations from their first message with the current prompt")
    .requiredOption("--pages <labels>", "comma-separated page labels, e.g. ari-1,lora-1")
    .requiredOption("--budget-usd <dollars>", "the rebuild's whole budget in USD", (value) => {
      const dollars = Number(value);
      if (!Number.isFinite(dollars) || dollars <= 0 || dollars > 200) throw new InvalidArgumentError("a positive amount up to 200");
      return dollars;
    })
    .option("--note <text>", "why, kept with the rebuild")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { createFanFactRebuild, findPageByLabel } = await import("@agency_hub_core/db");
        const { microUsdFromDollars } = await import("@agency_hub_core/shared");
        const { FAN_FACTS_PROMPT_VERSION } = await import("./services/fan-facts/prompt.ts");
        const labels = [...new Set(String(options.pages).split(",").map((label) => label.trim()).filter(Boolean))];
        const pageIds: number[] = [];
        for (const label of labels) {
          const stored = await findPageByLabel(app.db, label);
          if (!stored) throw new Error(`no page "${label}"`);
          pageIds.push(stored.page.id);
        }
        const rebuild = await createFanFactRebuild(app.db, {
          pageIds,
          promptVersion: FAN_FACTS_PROMPT_VERSION,
          budgetMicroUsd: microUsdFromDollars(options.budgetUsd as number),
          note: typeof options.note === "string" ? options.note.slice(0, 300) : null,
        });
        console.log(`rebuild #${rebuild.id}: ${rebuild.conversations} conversations, ${rebuild.messages} messages, prompt v${FAN_FACTS_PROMPT_VERSION}, budget $${options.budgetUsd as number}`);
      } finally {
        await app.close();
      }
    });

  program
    .command("fan-facts:rebuild-status")
    .description("Show the facts rebuilds: conversations by state, runs, spend")
    .action(async () => {
      const app = await createAppContext();
      try {
        const { listFanFactRebuilds } = await import("@agency_hub_core/db");
        const { formatUsdFromMicroUsd } = await import("@agency_hub_core/shared");
        for (const rebuild of await listFanFactRebuilds(app.db)) {
          const c = rebuild.conversations;
          console.log(
            `#${rebuild.id} v${rebuild.promptVersion} ${rebuild.requestedAt.toISOString()}`
              + ` pending=${c.pending} running=${c.running} done=${c.done} stopped=${c.stopped}`
              + ` runs=${rebuild.runs} facts=${rebuild.factsAdded}`
              + ` spent=${formatUsdFromMicroUsd(rebuild.spentMicroUsd)} of ${formatUsdFromMicroUsd(rebuild.budgetMicroUsd)}`,
          );
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("fan-facts:rebuild-stop")
    .description("Stop a facts rebuild: its open conversations go back to the live lane as they are")
    .requiredOption("--id <id>", "rebuild id", parsePositiveInt)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { stopFanFactRebuild } = await import("@agency_hub_core/db");
        const stopped = await stopFanFactRebuild(app.db, { rebuildId: options.id as number, now: new Date() });
        console.log(`#${options.id as number}: ${stopped} conversations stopped`);
      } finally {
        await app.close();
      }
    });

  program
    .command("ai:persona-set")
    .description("Replace a persona's prompt text with a file's (the dashboard's audited write)")
    .requiredOption("--key <key>", "persona key")
    .requiredOption("--file <path>", "the new prompt text")
    .requiredOption("--expected-version <n>", "the persona's current version", parsePositiveInt)
    .action(async (options) => {
      const systemBlock = await readFile(options.file as string, "utf8");
      if (!/\S/.test(systemBlock) || systemBlock.length > 50_000) {
        throw new Error("The prompt text must hold non-whitespace text, at most 50000 characters");
      }
      const app = await createAppContext();
      try {
        const { findAiPersonaByKey } = await import("@agency_hub_core/db");
        const current = await findAiPersonaByKey(app.db, options.key as string);
        if (!current) {
          throw new Error(`unknown persona: ${options.key as string}`);
        }
        const { updateAiPersonaAudited } = await import("./modules/ai/persona-admin.ts");
        const persona = await updateAiPersonaAudited(app, auditContext(), {
          key: current.key,
          displayName: current.displayName,
          systemBlock,
          expectedVersion: options.expectedVersion as number,
        });
        console.log(`${persona.key}: version ${persona.revision}, ${persona.systemBlock.length} chars`);
      } finally {
        await app.close();
      }
    });

  // chat-extension Telegram spec §5.5: add a persona, or replace its text, as
  // the owner's dashboard does, audited under the CLI's source. The admin
  // route needs an owner's cookie session; this is the operator's lane.
  const persona = program.command("persona");
  persona
    .command("put")
    .description("Add a persona, or replace its name and text (an existing one needs --expected-version)")
    .requiredOption("--key <key>", "persona key")
    .requiredOption("--display-name <name>", "the name the extension shows")
    .requiredOption("--from-file <path>", "the prompt text; - reads standard input")
    .option("--expected-version <n>", "the persona's current version, to replace an existing one", parsePositiveInt)
    .action(async (options) => {
      const path = options.fromFile as string;
      const systemBlock = path === "-" ? await readStdinText() : await readFile(path, "utf8");
      const parsed = adminAiPersonaCreateBodySchema.safeParse({
        key: options.key,
        displayName: options.displayName,
        systemBlock,
      });
      if (!parsed.success) {
        throw new Error(`invalid persona: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
      }
      const input = parsed.data;
      const app = await createAppContext();
      try {
        const { findAiPersonaByKey } = await import("@agency_hub_core/db");
        const { createAiPersonaAudited, updateAiPersonaAudited } = await import("./modules/ai/persona-admin.ts");
        const current = await findAiPersonaByKey(app.db, input.key);
        if (!current) {
          const created = await createAiPersonaAudited(app, auditContext(), input);
          console.log(`${created.key}: created, version ${created.revision}, ${created.systemBlock.length} chars`);
          return;
        }
        if (current.archivedAt !== null) {
          throw new Error(`persona ${current.key} is archived; restore it in the dashboard first`);
        }
        if (current.displayName === input.displayName && current.systemBlock === input.systemBlock) {
          console.log(`${current.key}: unchanged, version ${current.revision}`);
          return;
        }
        if (options.expectedVersion === undefined) {
          throw new Error(
            `persona ${current.key} exists (version ${current.revision}) with other text; `
              + "pass --expected-version to replace it",
          );
        }
        const updated = await updateAiPersonaAudited(app, auditContext(), {
          ...input,
          expectedVersion: options.expectedVersion as number,
        });
        console.log(`${updated.key}: version ${updated.revision}, ${updated.systemBlock.length} chars`);
      } finally {
        await app.close();
      }
    });

  program
    .command("ai:feature-smoke")
    .description("Exercise a kernel AI feature end-to-end against this environment (spends provider budget)")
    .requiredOption("--feature <feature>", "fast-reply | improve-draft | help-me | fan-summary | chat-review | ping | hi-greeting | coach-chat | fan-notes-fill")
    .requiredOption("--page <label>", "page label")
    .requiredOption("--conversation <ref>", "conversation ref (OF: the fan id; Fansly canonical: the groupId)")
    .requiredOption("--as-user-id <id>", "immutable chatter/owner ID the generation is attributed to", parseUserId)
    .option("--draft <text>", "improve-draft input")
    .option("--question <text>", "coach-chat: the chatter's question (required for coach-chat)")
    .option("--fan <ref>", "canonical fan ref (Fansly: separate from the --conversation groupId)")
    .option("--model <model>", "gateway model override")
    .option("--summary-mode <mode>", "fan-summary: full | short")
    .option("--note-fields <labels>", "fan-notes-fill: comma-separated questionnaire labels, e.g. \"Имя,Локация,Возраст\"")
    .option("--note-values <values>", "fan-notes-fill merge mode: the current value per --note-fields label, '|'-separated (values hold commas), empty for an empty field, e.g. \"Ethan|Australia, Brisbane|\"")
    .action(async (options) => {
      // Fail fast with a clear CLI message instead of a server 400: the T5 gate
      // rejects coach-chat without a chatterQuestion before any provider call.
      // This is platform-independent, so it stays ahead of the app context.
      if (options.feature === "coach-chat" && !options.question?.trim()) {
        throw new Error("coach-chat requires --question <text>");
      }
      let summaryMode: "full" | "short" | undefined;
      if (options.summaryMode !== undefined) {
        if (options.summaryMode !== "full" && options.summaryMode !== "short") {
          throw new Error(`--summary-mode must be "full" or "short" (got ${String(options.summaryMode)})`);
        }
        summaryMode = options.summaryMode;
      }
      // The smoke calls the feature service directly, past the route's schema:
      // check the labels with the contract's own rules here.
      let noteFields: string[] | undefined;
      if (options.noteFields !== undefined) {
        const parsed = aiNoteFieldsSchema.safeParse(String(options.noteFields).split(","));
        if (!parsed.success) {
          throw new Error(`--note-fields: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
        }
        noteFields = parsed.data;
      }
      if (options.feature === "fan-notes-fill" && noteFields === undefined) {
        throw new Error("fan-notes-fill requires --note-fields <labels>");
      }
      // Merge mode: one value per label, in the labels' order, checked like
      // the labels (the contract's rules, then the service's alignment).
      let noteValues: string[] | undefined;
      if (options.noteValues !== undefined) {
        const parsed = aiNoteValuesSchema.safeParse(String(options.noteValues).split("|"));
        if (!parsed.success) {
          throw new Error(`--note-values: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
        }
        if (noteFields === undefined || parsed.data.length !== noteFields.length) {
          throw new Error(
            `--note-values: ${parsed.data.length} values for ${noteFields?.length ?? 0} --note-fields labels; give one per label`,
          );
        }
        noteValues = parsed.data;
      }
      const app = await createAppContext();
      try {
        const { prepareAiFeatureStream } = await import("./modules/ai/index.ts");
        const { principalSandboxOf } = await import("./services/sandbox/realm.ts");
        // Resolve the page BEFORE the platform-specific --fan guard: the server
        // requires fanRef only on Fansly (P1-3), where the conversation is the
        // canonical groupId. On OnlyFans the conversation IS the fan id, so a
        // valid smoke needs no --fan. Load the page first so the guard keys off
        // the REAL platform instead of rejecting every coach-chat.
        const pageRow = await findPageByLabel(app.db, options.page);
        if (!pageRow) {
          throw new Error(`unknown page: ${options.page}`);
        }
        // Blocker 2 (P1-3): canonical Fansly coach-chat REQUIRES --fan so the
        // stored record's fan_ref carries the fan identity (conversationRef is
        // the groupId, which survives fan-scope erasure). Fail fast to match the
        // server gate before any provider spend.
        if (
          (
            options.feature === "coach-chat"
            || options.feature === "fan-notes-fill"
            || (options.feature === "fan-summary" && summaryMode === "short")
          )
          && pageRow.page.platform === "fansly"
          && !options.fan?.trim()
        ) {
          throw new Error(`${options.feature} requires --fan <ref> on fansly`);
        }
        const user = await findUserById(app.db, options.asUserId);
        if (!user || user.disabledAt !== null || user.deletedAt !== null
          || (user.role !== "owner" && user.role !== "chatter")) {
          throw new Error(`Active chatter or owner required: user ID ${options.asUserId}`);
        }
        const startedAt = Date.now();
        // Operator smoke runs as the named user with owner-style page reach
        // (canAccessPage: owner role passes; others need the assignment).
        const sandbox = await principalSandboxOf(app, user);
        const principal = {
          authMethod: "device_token" as const,
          user: { id: user.id, username: user.username, role: user.role },
          assignedPageIds: [pageRow.page.id],
          ...(sandbox ? { sandbox } : {}),
        };
        const stream = await prepareAiFeatureStream(
          app,
          principal as never,
          options.feature,
          {
            clientRequestId: randomUUID(),
            pageLabel: options.page,
            platform: pageRow.page.platform as "onlyfans" | "fansly",
            conversationRef: options.conversation,
            ...(options.draft ? { draftText: options.draft } : {}),
            ...(options.question ? { chatterQuestion: options.question } : {}),
            ...(options.fan ? { fanRef: options.fan } : {}),
            ...(options.model ? { model: options.model } : {}),
            ...(summaryMode === "short" ? { summaryMode: "short" as const } : {}),
            ...(noteFields ? { noteFields } : {}),
            ...(noteValues ? { noteValues } : {}),
          },
          options.feature === "fan-summary" ? { smokeContextScope: "cli-smoke" } : undefined,
        );
        const preparedMs = Date.now() - startedAt;
        let firstTokenMs: number | null = null;
        const abort = new AbortController();
        // Blocker 5 (P1-5a): drive the SAME terminal-stream consumer the HTTP
        // pump uses, so the CLI honors the coach ceiling and threads the real
        // outcome + stopReason into recordTerminal. Without this the smoke could
        // store a max_tokens-truncated fan-summary as `completed` with a NULL
        // stopReason, which the recap selector would then attach to a coach turn.
        const consumer = new AiGatewayTerminalStreamConsumer(stream.visibleOutputCeilingChars);
        let terminalFailure: AiProviderFailureClassification | null = null;
        let providerError: unknown;
        let rethrowProviderError = false;
        try {
          for await (const frame of stream.stream(abort.signal)) {
            if (frame.type === "content_delta" && frame.text.length > 0 && firstTokenMs === null) {
              firstTokenMs = Date.now() - startedAt;
            }
            const { ceilingCrossed } = consumer.note(frame);
            if (ceilingCrossed) {
              abort.abort();
              break;
            }
          }
          consumer.finish();
        } catch (error) {
          if (consumer.ceilingExceeded) {
            consumer.outcome = "failed";
          } else if (abort.signal.aborted) {
            consumer.outcome = "cancelled";
            providerError = error;
            rethrowProviderError = true;
          } else {
            consumer.outcome = "failed";
            terminalFailure = normalizeProviderStreamFailure(error, {
              provider: stream.provider,
              ...(consumer.streamedContent ? { failurePhase: "stream" as const } : {}),
            });
            providerError = error;
            rethrowProviderError = true;
          }
        }
        const totalMs = Date.now() - startedAt;
        await stream.recordTerminal(buildAiGatewayTerminalRecord(consumer, {
          outcome: consumer.outcome,
          failure: terminalFailure,
          durationMs: totalMs,
          completedAt: new Date(),
        }));
        if (rethrowProviderError) {
          throw providerError;
        }
        console.log(JSON.stringify({
          feature: options.feature,
          model: stream.meta.type === "meta" ? stream.meta.model : null,
          generationRef: stream.requestId,
          outcome: consumer.outcome,
          stopReason: consumer.stopReason,
          latencyMs: { contextAndPrepare: preparedMs, firstToken: firstTokenMs, total: totalMs },
          usage: consumer.usage,
          completionPreview: consumer.completionText.slice(0, 200),
        }, null, 2));
      } finally {
        await app.close();
      }
    });

  program
    .command("erasure:run")
    .description("Audited break-glass erasure across hot DB, ledger partitions, and lake (dry-run default)")
    .requiredOption("--scope <scope>", "fan | page | model")
    .requiredOption("--initiated-by-user-id <id>", "immutable owner ID initiating the erasure", parseUserId)
    .option("--platform <platform>", "fan scope: onlyfans | fansly")
    .option("--ref <ref>", "fan scope: the platform-native fan id")
    .option("--page <label>", "page scope: the page label")
    .option("--model <slug>", "model scope: the model slug")
    .option("--execute", "actually erase (requires --confirm)")
    .option("--confirm <scopeRef>", "must equal the scope ref printed by the dry run")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { planErasure, executeErasure, erasureScopeRef } = await import("./services/erasure/index.ts");
        const scope = (() => {
          if (options.scope === "fan") {
            if (!options.platform || !options.ref) {
              throw new Error("fan scope requires --platform and --ref");
            }
            return { scopeType: "fan" as const, platform: options.platform, fanRef: options.ref };
          }
          if (options.scope === "page") {
            if (!options.page) {
              throw new Error("page scope requires --page");
            }
            return { scopeType: "page" as const, pageLabel: options.page };
          }
          if (options.scope === "model") {
            if (!options.model) {
              throw new Error("model scope requires --model");
            }
            return { scopeType: "model" as const, modelSlug: options.model };
          }
          throw new Error(`unknown scope: ${options.scope}`);
        })();

        const initiator = await findUserById(app.db, options.initiatedByUserId);
        if (!initiator || initiator.role !== "owner"
          || initiator.disabledAt !== null || initiator.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.initiatedByUserId}`);
        }
        const scopeRef = erasureScopeRef(scope);

        if (!options.execute) {
          const plan = await planErasure(app, scope);
          await insertErasureLog(app.db, {
            scopeType: scope.scopeType,
            scopeRef,
            initiatedBy: initiator.id,
            dryRun: true,
            plan: plan as unknown as Record<string, unknown>,
          });
          await recordAudit(app, {
            source: "cli",
            actorUserId: initiator.id,
            eventType: "erasure.dry_run",
            metadata: { scopeRef, totalRows: plan.totalRows },
          });
          console.log(JSON.stringify(plan, null, 2));
          console.log(`\nDRY RUN — nothing erased. To execute:\n  erasure:run ... --execute --confirm '${scopeRef}'`);
          return;
        }

        if (options.confirm !== scopeRef) {
          throw new Error(`--execute requires --confirm '${scopeRef}' (got: ${options.confirm ?? "nothing"})`);
        }
        // The service records the executed-erasure audit itself (dual-write).
        const result = await executeErasure(app, scope, { initiatedBy: initiator.id });
        console.log(JSON.stringify({ logId: result.logId, executedCounts: result.executedCounts }, null, 2));
      } finally {
        await app.close();
      }
    });

  const user = program.command("user");

  // chat-extension Telegram spec §5.5: a persona's own Telegram account as a
  // page (no transactions, no sync), audited under the CLI's source.
  pageAdd
    .command("telegram")
    .description("Add a persona's Telegram account as a page: its user id, the AI proxy of another page, its default persona")
    .requiredOption("--model <slug>")
    .requiredOption("--label <label>")
    .requiredOption("--display-name <name>")
    .requiredOption("--account-id <id>", "the account's Telegram user id")
    .requiredOption("--proxy-from <label>", "the page whose AI gateway proxy this page uses")
    .requiredOption("--persona <key>", "the page's default persona (an active persona key)")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { addTelegramPage } = await import("./services/telegram-page.ts");
        const created = await addTelegramPage(app, auditContext(), {
          modelSlug: options.model as string,
          label: options.label as string,
          displayName: options.displayName as string,
          accountId: options.accountId as string,
          proxyFromLabel: options.proxyFrom as string,
          personaKey: options.persona as string,
        });
        console.log(
          `Created Telegram page ${created.label} (${created.id}): account ${created.accountId}, `
            + `proxy of ${created.proxyFromLabel}, persona ${created.personaKey}`,
        );
      } finally {
        await app.close();
      }
    });

  pageAdd
    .command("onlyfans")
    .requiredOption("--model <slug>")
    .requiredOption("--label <label>")
    .requiredOption("--username <username>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        // No pasted tokens, no hub proxy — identity is matched
        // against the accounts connected at the OFAPI vendor.
        const { page: created } = await onboardOnlyFansPage(app, {
          modelSlug: options.model,
          label: options.label,
          username: options.username,
        });
        await queueInitialFullSyncAfterPageCreate(app.config.databaseUrl, app, created.label);

        console.log(`Created OnlyFans page ${created.label} (${created.id})`);
        console.log(`Queued initial full sync for ${created.label}`);
      } finally {
        await app.close();
      }
    });

  page
    .command("list")
    .action(async () => {
      const app = await createAppContext();
      try {
        const rows = await listPages(app);
        printRows(
          [
            "platform",
            "model",
            "label",
            "username",
            "follower_count",
            "subscriber_count",
            "last_light_sync_at",
            "last_follower_sync_at",
            "proxy",
          ],
          rows.map((row) => [
            row.platform,
            row.model,
            row.label,
            row.username,
            row.follower_count,
            row.subscriber_count,
            row.last_light_sync_at,
            row.last_follower_sync_at,
            typeof row.proxy_url === "string"
              ? formatMaskedProxyUrl({
                url: row.proxy_url,
                hasAuth: Boolean(row.proxy_has_auth),
              })
              : null,
          ]),
        );
      } finally {
        await app.close();
      }
    });

  page
    .command("remove-proxy")
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        await removePageProxy(app, options.page);
        console.log(`Removed proxy for page ${options.page}`);
      } finally {
        await app.close();
      }
    });

  page
    .command("verify")
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        // A Fansly page is verified by its engine actor (step-3 design §3.5
        // item 6); a page being switched, or one the engine does not run,
        // refuses (409) — no legacy `/account/me` is left (step 4, S4-19).
        const onEngine = await verifyPageOnEngine(app, options.page);
        if (onEngine !== null) {
          console.log(`Verified page ${options.page} through the Fansly Sync Engine (${onEngine.username ?? "?"})`);
          return;
        }
        // OnlyMonster retired — OnlyFans pages have no pasted
        // credentials to verify; their access is the OFAPI mapping.
        const context = await resolvePageContext(app, options.page);
        printPageEgressSummary(await resolvePageEgressSummary({
          pageLabel: context.page.label,
          platform: context.platform,
          proxy: context.proxy,
          egressKey: context.egressKey,
        }));
        throw new Error(
          "OnlyMonster is retired: OnlyFans pages verify via their OFAPI mapping (setPageOfapiAccountId), not pasted credentials",
        );
      } finally {
        await app.close();
      }
    });

  page
    .command("proxy-ip")
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const route = await resolvePageRoute(app, options.page);
        if (!route.proxy) {
          throw new Error(`Page ${options.page} has no proxy configured`);
        }

        const [proxyIp, directIp] = await Promise.all([
          lookupExitIpViaDispatcher(route.proxy),
          lookupExitIpViaDispatcher(null),
        ]);

        console.log(`Page: ${route.pageLabel}`);
        console.log(`Platform: ${route.platform}`);
        console.log(`Proxy: ${formatMaskedProxyUrl(route.proxy)}`);
        console.log(`Proxy exit IP: ${proxyIp}`);
        console.log(`Direct exit IP: ${directIp}`);
        console.log(`Differs from direct: ${proxyIp !== directIp ? "yes" : "no"}`);
      } finally {
        await app.close();
      }
    });

  const voiceProfile = program.command("voice-profile");
  voiceProfile
    .command("set")
    .description("Bind an ElevenLabs voice to a Fansly or OnlyFans page (upsert; version auto-increments)")
    .requiredOption("--page <label>")
    .requiredOption("--voice-id <id>")
    .option("--model <model>", "ElevenLabs model id", "eleven_v3")
    .option("--stability <value>", "voice stability preset or number (stored in settings)", "natural")
    .option("--output-format <format>", "rendered audio format", "mp3_44100_128")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { version } = await setVoiceProfile(app, options.page, {
          voiceId: options.voiceId,
          model: options.model,
          stability: options.stability,
          outputFormat: options.outputFormat,
        });
        console.log(`Set voice profile for page ${options.page} (version ${version})`);
      } finally {
        await app.close();
      }
    });

  voiceProfile
    .command("show")
    .description("Print the page's voice binding (config only; no secrets)")
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const profile = await showVoiceProfile(app, options.page);
        if (!profile) {
          console.log(`Page ${options.page}: no voice profile`);
          return;
        }
        console.log(`Page: ${options.page}`);
        console.log(`Voice id: ${profile.voiceId}`);
        console.log(`Model: ${profile.model}`);
        console.log(`Output format: ${profile.outputFormat}`);
        console.log(`Settings: ${JSON.stringify(profile.settings)}`);
        console.log(`Version: ${profile.version}`);
        console.log(`Updated at: ${profile.updatedAt.toISOString()}`);
      } finally {
        await app.close();
      }
    });

  voiceProfile
    .command("clear")
    .description("Remove the page's voice binding (no-op when none exists)")
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        await removeVoiceProfile(app, options.page);
        console.log(`Cleared voice profile for page ${options.page}`);
      } finally {
        await app.close();
      }
    });

  program
    .command("fansly:ws-recovery-manifest")
    .description("Read-only provenance and reader-state check for up to 20 exact retained WS messages; never prints message text")
    .requiredOption("--input <file>", "JSON with pageLabel and exact observationId/groupRef/messageRef targets")
    .action(async (options: { input: string }) => {
      const request: unknown = JSON.parse(await readFile(options.input, "utf8"));
      const app = await createAppContext();
      try { console.log(JSON.stringify(await buildFanslyWsRecoveryManifest(app, request), null, 2)); }
      finally { await app.close(); }
    });

  program
    .command("fansly:decode-ws")
    .description("B0: apply pending live-overlay receipts from durable WS raw; no provider requests")
    .requiredOption("--page <label>", "one exact page label")
    .option("--max-batches <n>", "at most 20 retained observations per batch", "50")
    .action(async (options) => {
      const limit = Number(options.maxBatches);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new InvalidArgumentError("max-batches must be 1..1000");
      const app = await createAppContext();
      try {
        const stored = await findPageByLabel(app.db, options.page);
        if (!stored) throw new Error("Page not found");
        // The worker timer does the same; this is the offline repair path.
        const resolvePayload = fanslyWsLivePayloadResolver(app);
        const live: Record<string, number> = {};
        // One forward walk: a receipt left pending (failure, erasure in
        // progress, another applier) is passed, never listed again.
        let after = 0;
        for (let batch = 0; batch < limit; batch++) {
          const pending = await listPendingFanslyWsLiveReceipts(app.db, {
            pageId: stored.page.id, afterObservationId: after, limit: 20,
          });
          for (const observationId of pending) {
            const result = await applyFanslyWsLive(app, observationId, resolvePayload, routeFanslyWsReceiptDemand);
            const key = result?.status ?? "failed";
            live[key] = (live[key] ?? 0) + 1;
          }
          if (pending.length < 20) break;
          after = pending.at(-1)!;
        }
        console.log(JSON.stringify({ pageId: stored.page.id, live }));
      } finally { await app.close(); }
    });

  program
    .command("ofapi:bindings:reconcile")
    .description(
      "Reconcile OFAPI custody against the live roster — seed creator ids, "
        + "rebind pages whose account died, attach same-creator accounts as history (report only by default)",
    )
    .option("--execute", "apply the reported actions (default: report without writing)")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        // The CLI is an operator act: it runs regardless of the minutely flag.
        const result = await runOfapiBindingReconcile(app, { dryRun: !options.execute });
        console.log(JSON.stringify(result, null, 2));
        if (result.skipped !== null) process.exitCode = 1;
        // A rebind applied here is not reported by the worker's next pass,
        // so the link series' run after a rebind is queued from here, as the
        // worker does for its own.
        try {
          const queued = await queueOfapiLinkStatsRunsAfterOperatorRebind(app, result.actions, () => {
            const boss = new PgBoss({ connectionString: app.config.databaseUrl });
            attachCliPgBossErrorLogger(boss);
            return boss;
          });
          if (queued.length > 0) {
            console.log(`Link series: a read of page(s) ${queued.join(", ")} is queued in 20 minutes.`);
          }
        } catch (error) {
          console.error(
            `The rebind is applied, but the link series' read after it could not be queued `
              + `(${describeError(error)}); the page is read at the next window.`,
          );
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  // OnlyFans traffic sources (plan 2026-10-08, PR 11): "link → channel →
  // contractor" with dates. One link has one channel and one channel one
  // contractor at any instant; a conflict writes nothing. Audited.
  const printTrafficBindingsFailure = (error: unknown) => {
    if (error instanceof TrafficBindingsConflictError) {
      console.log(JSON.stringify({ written: false, conflicts: error.conflicts }, null, 2));
    } else if (error instanceof TrafficBindingsFileError) {
      console.error(error.message);
    } else {
      throw error;
    }
    process.exitCode = 1;
  };

  program
    .command("traffic:bindings:import")
    .description(
      "import channels, contractors and dated link bindings from a JSON file "
        + "(format hub.traffic-bindings.v1); prints the plan, writes only with --write",
    )
    .requiredOption("--file <json>", "the bindings file")
    .option("--write", "apply the plan (default: show what would change, write nothing)", false)
    .action(async (options: { file: string; write: boolean }) => {
      const app = await createAppContext();
      try {
        const result = await runTrafficBindingsImport(app.db, { file: options.file, write: Boolean(options.write) });
        console.log(JSON.stringify(result, null, 2));
        if (result.conflicts.length > 0) process.exitCode = 1;
      } catch (error) {
        printTrafficBindingsFailure(error);
      } finally {
        await app.close();
      }
    });

  program
    .command("traffic:bindings:set")
    .description(
      "from --from the link is the channel's: its open binding to another channel is closed at --from "
        + "(a bare date is 00:00 Moscow)",
    )
    .requiredOption("--page <label>", "the OnlyFans page")
    .requiredOption("--kind <kind>", "trial | tracking")
    .requiredOption("--link <id>", "the OnlyFans link id")
    .requiredOption("--channel <key>", "the channel key, <model>.<channel>")
    .requiredOption("--from <date>", "YYYY-MM-DD (00:00 Moscow) or an ISO instant with Z or an offset")
    .option("--basis <basis>", "confirmed | assumed_link_created", "confirmed")
    .option("--note <text>", "a note on the new binding")
    .option("--dry-run", "show the change, write nothing", false)
    .action(async (options: {
      page: string; kind: string; link: string; channel: string; from: string;
      basis: string; note?: string; dryRun: boolean;
    }) => {
      const app = await createAppContext();
      try {
        const result = await runTrafficBindingsSet(app.db, {
          page: options.page,
          kind: options.kind,
          link: options.link,
          channel: options.channel,
          from: options.from,
          basis: options.basis,
          ...(options.note === undefined ? {} : { note: options.note }),
          write: !options.dryRun,
        });
        console.log(JSON.stringify(result, null, 2));
        if (result.conflicts.length > 0) process.exitCode = 1;
      } catch (error) {
        printTrafficBindingsFailure(error);
      } finally {
        await app.close();
      }
    });

  program
    .command("traffic:bindings:list")
    .description("contractors with their journal names, channels with their contractor terms and counter page, and link bindings with dates and start basis (JSON)")
    .option("--page <label>", "only this page's link bindings")
    .option("--channel <key>", "only this channel")
    .action(async (options: { page?: string; channel?: string }) => {
      const app = await createAppContext();
      try {
        console.log(JSON.stringify(await runTrafficBindingsList(app.db, options), null, 2));
      } finally {
        await app.close();
      }
    });

  program
    .command("traffic:contractors:ledger-names <contractor>")
    .description(
      "the contractor's names as the ledger's journal writes them in «Кому/Откуда» (what was paid is read by them); "
        + "replaces the list, --none empties it",
    )
    .option("--name <name>", "a name as in the journal (repeat for several)", (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option("--none", "no names", false)
    .option("--dry-run", "show the change, write nothing", false)
    .action(async (contractor: string, options: { name: string[]; none: boolean; dryRun: boolean }) => {
      if (options.none === (options.name.length > 0)) {
        console.error("give --name (one or more) or --none");
        process.exitCode = 1;
        return;
      }
      const app = await createAppContext();
      try {
        const result = await runTrafficContractorLedgerNames(app.db, { contractor, names: options.none ? [] : options.name, write: !options.dryRun });
        console.log(JSON.stringify(result, null, 2));
      } catch (error) {
        printTrafficBindingsFailure(error);
      } finally {
        await app.close();
      }
    });

  program
    .command("traffic:channels:counter-page <channel>")
    .description(
      "a source that works past links: its arrivals are this page's counter of new subscribers; --none: measured by its links",
    )
    .option("--page <label>", "the page whose subscriber counter measures the source")
    .option("--none", "no counter page", false)
    .option("--dry-run", "show the change, write nothing", false)
    .action(async (channel: string, options: { page?: string; none: boolean; dryRun: boolean }) => {
      if (options.none === (options.page !== undefined)) {
        console.error("give --page <label> or --none");
        process.exitCode = 1;
        return;
      }
      const app = await createAppContext();
      try {
        const result = await runTrafficChannelCounterPage(app.db, { channel, page: options.none ? null : options.page!, write: !options.dryRun });
        console.log(JSON.stringify(result, null, 2));
      } catch (error) {
        printTrafficBindingsFailure(error);
      } finally {
        await app.close();
      }
    });

  program
    .command("link-fans:reproject")
    .description(
      "rebuild a page's link ↔ fan projection (walks, fans, periods) from the fan sweep's journal "
        + "in one transaction; prints the difference against the current state, writes only with --write "
        + "(a dry run that finds a difference exits 1)",
    )
    .requiredOption("--page <label>", "the OnlyFans page")
    .option(
      "--from <instant>",
      "start at this instant as if the journal began there (YYYY-MM-DD = 00:00 Moscow, or an ISO instant)",
    )
    .option("--write", "replace the projection with the rebuild (default: compare only, write nothing)", false)
    .action(async (options: { page: string; from?: string; write: boolean }) => {
      const app = await createAppContext();
      try {
        const found = await findPageByLabel(app.db, options.page);
        if (!found || found.page.platform !== "onlyfans") {
          throw new Error(`No active OnlyFans page labelled ${options.page}`);
        }
        const result = await rebuildLinkFanProjection(app, {
          pageId: found.page.id,
          ...(options.from === undefined ? {} : { from: parseTrafficInstant(options.from) }),
          write: Boolean(options.write),
        });
        console.log(JSON.stringify({ page: options.page, ...result }, null, 2));
        if (!result.written && !result.diff.identical) process.exitCode = 1;
      } finally {
        await app.close();
      }
    });

  program
    .command("events:replay")
    .description(
      "Re-run canonicalizers over retained observations (idempotent via domain_event_keys)",
    )
    .option("--kind <k>", "observation kind; may be repeated", collectStringOption, [])
    .option("--from <iso>", "received_at lower bound (inclusive)")
    .option("--to <iso>", "received_at upper bound (exclusive)")
    .option("--account <id>", "restrict to one internal account (page) id", (v) => Number.parseInt(v, 10))
    .option("--parse-version <n>", "process observations below this parse version (default: each family's current)", (v) => Number.parseInt(v, 10))
    .option("--dry-run", "canonicalize and count without appending or stamping")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        // §3.2c(ii), up front: a drain across history aims PROVIDER-DATED
        // appends (message.material_observed, post.observed) at the months it
        // is asked to replay. If one of those months has no attached
        // domain_events partition, every such row fails ExecFindPartition
        // (23514) and is retried by every later sweep — so refuse before
        // dispatching any work. The engine
        // gate inside runCanonicalization still covers the rows this window
        // check cannot see; this one exists so an operator learns it in one
        // second instead of after an hour of blocked rows.
        if (!options.dryRun && (options.from || options.to)) {
          const months = replayWindowMonths(
            options.from ? new Date(options.from) : null,
            options.to ? new Date(options.to) : null,
          );
          try {
            await assertDomainEventTargetMonthsAttached(app.db, months);
          } catch (error) {
            if (error instanceof DomainEventTargetMonthsUnattachedError) {
              console.error(`REFUSED before dispatching work: ${error.message}`);
              for (const blocked of error.blocked) {
                console.error(
                  `  ${blocked.month}: ${blocked.shape}`
                    + (blocked.detachedRelations.length > 0
                      ? ` (${blocked.detachedRelations.join(", ")})`
                      : "")
                    + ` — recovery: ${blocked.recovery}`,
                );
              }
              process.exitCode = 1;
              return;
            }
            throw error;
          }
        }
        const result = await runCanonicalization(app, {
          ...(options.kind.length > 0 ? { kinds: options.kind } : {}),
          ...(options.account !== undefined ? { accountId: options.account } : {}),
          ...(options.from ? { from: new Date(options.from) } : {}),
          ...(options.to ? { to: new Date(options.to) } : {}),
          ...(options.parseVersion !== undefined ? { belowParseVersion: options.parseVersion } : {}),
          dryRun: Boolean(options.dryRun),
        });
        console.log(JSON.stringify(result));
        console.log(
          `${options.dryRun ? "[dry-run] would append" : "appended"} ${result.appended}, ` +
            `deduped ${result.deduped}, stamped ${result.stamped}, ` +
            `scanned ${result.scanned}, skipped-unmapped ${result.skippedUnmapped}, ` +
            `quarantined ${result.quarantined}, ` +
            `errored ${result.errored}, partition-blocked ${result.partitionBlocked}, binding-conflicts ${result.bindingConflicts.length}`,
        );
        if (result.partitionBlocked > 0) {
          // A run reporting partitionBlocked > 0 is a SKIPPED step, not a
          // passed one (#191/#194).
          for (const anomaly of result.partitionAnomalies) {
            console.error(
              `BLOCKED ${anomaly.family} @ ${anomaly.month} (${anomaly.shape}) — `
                + `recovery: ${anomaly.recovery}`,
            );
          }
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("tip-contexts:backfill")
    .description(
      "Replay retained Fansly dm_messages raw payloads into exact transaction tip contexts",
    )
    .option("--account <id>", "restrict to one internal account (page) id", parsePositiveInt)
    .option("--after-id <id>", "start after this sync_raw_payloads id", parseNonnegativeInt, 0)
    .option("--batch-size <n>", "raw keyset batch size, max 5000", parsePositiveInt, 500)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const result = await runTransactionTipContextsBackfill(app, {
          afterRawPayloadId: options.afterId,
          batchSize: options.batchSize,
          ...(options.account === undefined ? {} : { accountId: options.account }),
        });
        console.log(JSON.stringify(result));
        console.log(
          `scanned ${result.rawPayloadsScanned} raw payloads in ${result.batches} batches; `
            + `parsed ${result.contextsParsed}/${result.tipItemsSeen} tip items, `
            + `upserted ${result.contextsUpserted}, unchanged ${result.contextsUnchanged}, `
            + `conflicts ${result.conversationConflicts}, rejected ${result.rejectedItems}, `
            + `erasure-fenced ${result.contextsErasureFenced}, `
            + `invalid sidecars ${result.invalidSidecars}; `
            + `last raw id ${result.lastRawPayloadId} `
            + `(frozen high-water ${result.rawHighWaterId})`,
        );
      } finally {
        await app.close();
      }
    });

  program
    .command("corrections:intake-lineage")
    .description(
      "W2.1: journal the observations the reconciler cannot lineage-resolve — "
        + "verbatim from the webhook journal/snapshot when the payload survives, reconstructed "
        + "from the archive material head when it does not",
    )
    .option("--dry-run", "count without writing", false)
    .option("--batch <n>", "batch size (default 200)", (v) => Number.parseInt(v, 10))
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const result = await runDmCorrectionsLineageIntake(app, {
          dryRun: Boolean(options.dryRun),
          ...(options.batch !== undefined ? { batchSize: options.batch } : {}),
        });
        console.log(JSON.stringify(result));
        console.log(
          `${options.dryRun ? "[dry-run] would intake" : "intaken"} ${result.journalIntaken} journal `
            + `+ ${result.materialIntaken} material (already-resolvable ${result.alreadyResolvable}, `
            + `stubs ${result.stubsSkipped}, errored ${result.errored}) of ${result.scanned} scanned`,
        );
      } finally {
        await app.close();
      }
    });

  // Owner decision 2026-09-29, an owner-run one-off: dry-run
  // default (READ ONLY), `--execute` opts in, a re-run reports zeros. It deletes
  // queue state only and makes no Fansly call. `--execute` waits for the
  // media_plane, creator_posts and fansly_stats projectors to reach the journal
  // head, and refuses when they do not.
  program
    .command("fansly:media-stats-prune-dm-only")
    .description(
      "Delete the media_stats queue rows of media the page showed only in DMs: not queued "
        + "from a post or the account statistics, not attached to a post as media (a bundle "
        + "ref is not media), not in a bundle on a post, not named by stats_top_media, and not "
        + "first seen on a post or in the account statistics. Heads, buckets and journal stay. "
        + "Dry-run default; idempotent; "
        + "--execute refuses while its projectors are behind the journal head",
    )
    .option("--execute", "actually delete (default is a read-only dry-run count)")
    .option("--account <id>", "restrict to one internal account (page) id", parsePositiveInt)
    .option(
      "--wait-seconds <n>",
      "--execute: how long to wait for the projectors to reach the journal head",
      parseNonnegativeInt,
      DM_ONLY_PRUNE_DEFAULT_WAIT_MS / 1000,
    )
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const result = await runFanslyMediaStatsDmOnlyPrune(app, {
          dryRun: !options.execute,
          waitMs: options.waitSeconds * 1000,
          ...(options.account !== undefined ? { accountId: options.account } : {}),
        });
        console.log(JSON.stringify(result));
        for (const lag of result.lagging) {
          console.log(
            `page ${lag.pageId} (${lag.pageLabel}): ${lag.projection} at ${lag.watermark}, `
              + `journal head ${lag.head} (${lag.head - lag.watermark} behind)`,
          );
        }
        if (result.refused) {
          console.error(
            "REFUSED: the projectors above did not reach the journal head in time. A row queued "
              + "before the deploy is kept by its post in creator_posts or its ranking in "
              + "stats_top_media, which may not be projected yet. Nothing was deleted; re-run "
              + "once they catch up, or with a longer --wait-seconds.",
          );
          process.exitCode = 1;
          return;
        }
        for (const page of result.pages) {
          console.log(
            `page ${page.pageId} (${page.pageLabel}): ${page.rows} `
              + `(visited ${page.visited}, dirty ${page.dirty}, headless ${page.headless})`,
          );
        }
        console.log(
          `${result.dryRun ? "[dry-run] would delete" : "deleted"} ${result.rows} `
            + `DM-only media_stats rows (visited ${result.visited}, dirty ${result.dirty}, `
            + `headless ${result.headless}) on ${result.pages.length} page(s)`,
        );
        if (result.dryRun && result.lagging.length > 0) {
          console.log(
            "[dry-run] projectors are behind the journal head (above): --execute waits for "
              + "them and refuses if they do not catch up.",
          );
        }
      } finally {
        await app.close();
      }
    });

  // H2 (INC-001). Both commands are owner-run one-offs: dry-run is the
  // default (inside a READ ONLY transaction — it cannot write), `--execute`
  // opts in, a re-run reports zeros. Neither calls OFAPI.
  program
    .command("events:repair-ofapi-ppv-refs")
    .description(
      "INC-001: append superseding message.ppv_unlocked events (refs re-derived from the source "
        + "observation, original occurred_at, dedup supersedes:<id>) for the pre-2026-07-15 "
        + "events that carry the creator id as fan/conversation ref. Dry-run default; idempotent",
    )
    .option("--execute", "actually append (default is a read-only dry-run count)")
    .option("--account <id>", "restrict to one internal account (page) id", parsePositiveInt)
    .option("--limit <n>", "max candidate events to examine this run", parsePositiveInt)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const result = await runOfapiPpvRefRepair(app, {
          dryRun: !options.execute,
          ...(options.account !== undefined ? { accountId: options.account } : {}),
          ...(options.limit !== undefined ? { limit: options.limit } : {}),
        });
        console.log(JSON.stringify(result));
        console.log(
          `${result.dryRun ? "[dry-run] would repair" : "repaired"} ${result.repaired} `
            + `(already ${result.alreadyRepaired}, already-correct ${result.alreadyCorrect}, `
            + `missing-obs ${result.missingObservation}, lineage-mismatch ${result.lineageMismatch}, `
            + `body-unavailable ${result.unavailableBody}, no-chat-ref ${result.missingChatRef}, `
            + `partition-blocked ${result.partitionBlocked}, errored ${result.errored}) `
            + `of ${result.scanned} scanned`,
        );
        if (result.errored > 0 || result.partitionBlocked > 0) {
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("archive:backfill-ppv-purchases")
    .description(
      "INC-001: carry historical PPV purchases (unlock events + hot purchased_at) into "
        + "page_dm_messages.purchased_at, message_archive.is_opened and "
        + "dm_message_archive.is_opened. Monotonic, never inserts. Dry-run default; idempotent",
    )
    .option("--execute", "actually write (default is a read-only dry-run count)")
    .option("--account <id>", "restrict to one internal account (page) id", parsePositiveInt)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const result = await runPpvPurchaseBackfill(app, {
          dryRun: !options.execute,
          ...(options.account !== undefined ? { accountId: options.account } : {}),
        });
        console.log(JSON.stringify(result));
        console.log(
          `${result.dryRun ? "[dry-run] would mark" : "marked"}: `
            + `hot purchased_at ${result.hotPurchasedMarked}, `
            + `message_archive is_opened ${result.messageArchiveOpened}, `
            + `dm_message_archive is_opened ${result.dmArchiveOpened} `
            + `(${result.facts} purchase facts in scope)`,
        );
      } finally {
        await app.close();
      }
    });

  // The owner-declared restrictions of the configured OFAPI key, checked before every
  // OFAPI request (assertOfapiConfiguredAccess). The console sets the same declaration;
  // this lets an operator save it right after the key returns, before accounts reconnect.
  program
    .command("ofapi:key-scope")
    .description("Print the declared restrictions of the configured OFAPI key, or replace its capabilities (--apply); audited")
    .option("--capabilities <list>", "comma list of reads,commands,webhooks,exports,uploads,links,vault, or 'all' for no restriction; vault alone allows only the vault upload, vault list create and add media to a vault list")
    .option("--owner-user-id <id>", "the active owner on whose word the restriction changes", parsePositiveInt)
    .option("--apply", "write the declaration (without it, print what would change)")
    .action(async (options: { capabilities?: string; ownerUserId?: number; apply?: boolean }) => {
      const app = await createAppContext();
      try {
        const { getOfapiKeyScope, applyOfapiKeyScope } = await import("./services/ofapi-vendor-usage.ts");
        const { ofapiCapabilitySchema } = await import("@agency_hub_core/contracts");
        const describe = (scope: Awaited<ReturnType<typeof getOfapiKeyScope>>) =>
          `key ${scope.credentialFingerprint.slice(0, 12)}…, version ${scope.version}: capabilities ${
            scope.capabilities === null ? "unrestricted" : scope.capabilities.join(",") || "none"
          }; accounts ${scope.accountIds === null ? "all" : scope.accountIds.join(",")}; visibility ${scope.visibility}`;
        const current = await getOfapiKeyScope(app);
        console.log(`current: ${describe(current)}`);
        if (options.capabilities === undefined) return;
        const capabilities = options.capabilities.trim() === "all"
          ? null
          : [...new Set(options.capabilities.split(",").map(item => item.trim()).filter(Boolean))]
            .map(item => ofapiCapabilitySchema.parse(item));
        if (options.apply !== true) {
          console.log(`dry run: would set capabilities ${capabilities === null ? "unrestricted" : capabilities.join(",") || "none"}`);
          return;
        }
        if (options.ownerUserId === undefined) throw new Error("--apply needs --owner-user-id");
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const next = await applyOfapiKeyScope(app, {
          credentialFingerprint: current.credentialFingerprint,
          expectedVersion: current.version,
          capabilities,
          accountIds: current.accountIds,
          visibility: current.visibility,
        }, owner.id);
        console.log(`applied: ${describe(next)}`);
      } finally {
        await app.close();
      }
    });

  program
    .command("ofapi:pending-reconcile")
    .description(
      "W7.4 (A47): settle-or-expire stale OFAPI pending transactions — REST rescan "
        + "(spends credits) settles what completed; whatever stays pending after a fresh "
        + "scan is retired like the Fansly anchor. Also runs daily at 03:25 UTC",
    )
    .option("--dry-run", "rescan in dry-run and report; expire nothing", false)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { runOfapiPendingReconcile } = await import("./services/ofapi-pending-reconcile.ts");
        const result = await runOfapiPendingReconcile(app, {
          mode: options.dryRun ? "dry-run" : "write",
        });
        console.log(JSON.stringify(result));
      } finally {
        await app.close();
      }
    });

  program
    .command("fansly:backscroll-report")
    .description("Manifest: per-conversation hot vs archive coverage + cursor state")
    .action(async () => {
      const app = await createAppContext();
      try {
        const rows = await listFanslyBackscrollManifest(app.db);
        for (const row of rows) {
          console.log(JSON.stringify(row));
        }
        const complete = rows.filter((row) => row.archiveCount >= row.hotCount).length;
        console.log("");
        console.log(`conversations: ${rows.length}; archive>=hot: ${complete}; gaps: ${rows.length - complete}`);
      } finally {
        await app.close();
      }
    });

  program
    .command("projection:rebuild")
    .description("W10/WP-F1: rebuild a projection from the domain-event ledger. "
      + "The set of names comes from the PROJECTION REGISTRY "
      + "(services/projections/registry.ts), not from a hardcoded list here — a "
      + "projector nobody can rebuild is a projection you cannot repair, and the "
      + "registry is what makes forgetting one impossible. Every rebuild runs the "
      + "§3.2c(i) detached-partition preflight first; message_archive builds a SHADOW "
      + "and is never rebuilt in place.")
    .argument(
      "<projection>",
      `projection name (${projectionNames().join(" | ")})`,
    )
    .option("--account <id>", "restrict to one internal account (page) id", (v) => Number.parseInt(v, 10))
    .action(async (projection, options) => {
      const definition = findProjection(projection);
      if (definition === null) {
        throw new Error(`Unknown projection: ${projection}. Known: ${projectionNames().join(" | ")}`);
      }
      const app = await createAppContext();
      try {
        const scope = options.account !== undefined ? { accountId: options.account } : {};
        const result = await rebuildRegisteredProjection(app, definition.name, scope);
        console.log(JSON.stringify(result, null, definition.rebuildKind === "bespoke_shadow" ? 2 : 0));
        if (definition.rebuildKind === "bespoke_shadow") {
          // W10: the old delete+replay rebuild was lossy — the
          // replay sees only attached domain_events partitions and the reset
          // destroyed legacy-seed rows. The shadow build lifts legacy seeds
          // verbatim, replays behind the detached-partition hard gate, and
          // NEVER touches the live table; the swap is a separate command.
          console.log(
            "Shadow build complete. Next: `archive:rebuild-verify` (must report ok), "
              + "then the owner-gated `archive:rebuild-switch --execute` "
              + "(docs/runbooks/message-archive-rebuild.md).",
          );
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("archive:rebuild-preflight")
    .description("W10 R0: message-archive rebuild census — per-account event-sourced rows, "
      + "legacy seeds by source, unrecoverable-if-dropped rows, detached-partition census")
    .option("--account <id>", "restrict to one internal account (page) id", (v) => Number.parseInt(v, 10))
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { runArchiveRebuildPreflight } = await import(
          "./services/projections/message-archive-rebuild.ts"
        );
        const scope = options.account !== undefined ? { accountId: options.account } : {};
        const result = await runArchiveRebuildPreflight(app, scope);
        console.log(JSON.stringify(result, null, 2));
      } finally {
        await app.close();
      }
    });

  program
    .command("archive:rebuild-verify")
    .description("W10 R2: fidelity proof — shadow ⊇ message_archive set difference plus "
      + "per-row material comparison; nonzero missing rows exits 1 and forbids the switch")
    .option("--account <id>", "restrict to one internal account (page) id", (v) => Number.parseInt(v, 10))
    .option("--sample <n>", "max diff/missing sample rows (default 20)", (v) => Number.parseInt(v, 10))
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { verifyMessageArchiveShadow } = await import(
          "./services/projections/message-archive-rebuild.ts"
        );
        const result = await verifyMessageArchiveShadow(app, {
          ...(options.account !== undefined ? { accountId: options.account } : {}),
          ...(options.sample !== undefined ? { sampleLimit: options.sample } : {}),
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) {
          console.error(
            `VERIFICATION FAILED: ${result.missing} message_archive row(s) missing from the shadow.`,
          );
          process.exitCode = 1;
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("archive:rebuild-switch")
    .description("W10 R3 (OWNER-GATED — ask the owner before running with --execute): atomically "
      + "swap message_archive_shadow into place in ONE transaction (old table kept as "
      + "message_archive_retired_<ts>, watermark reset to the shadow's replay high-seq). "
      + "PAUSE the archive sweep worker for the window: docs/runbooks/message-archive-rebuild.md")
    .option("--execute", "actually switch (default is a dry-run report)")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { planMessageArchiveShadowSwitch, switchMessageArchiveShadow } = await import(
          "./services/projections/message-archive-rebuild.ts"
        );
        if (!options.execute) {
          const plan = await planMessageArchiveShadowSwitch(app);
          console.log(JSON.stringify({ dryRun: true, ...plan }, null, 2));
          console.log(
            plan.wouldSwitch
              ? "Dry run only. Before --execute: (1) owner confirmation, (2) PAUSE the archive "
                + "sweep worker (`docker compose stop worker` on the VPS), (3) fresh "
                + "archive:rebuild-verify. Runbook: docs/runbooks/message-archive-rebuild.md"
              : "Switch would be REFUSED (missing rows) — re-run the shadow build, then verify.",
          );
          if (!plan.wouldSwitch) {
            process.exitCode = 1;
          }
          return;
        }
        const result = await switchMessageArchiveShadow(app);
        console.log(JSON.stringify(result, null, 2));
        console.log(
          `Switched. Old table kept as ${result.retiredTable} (its drop is a separate owner `
            + "decision). Resume the archive sweep worker now (`docker compose start worker`).",
        );
      } finally {
        await app.close();
      }
    });

  program
    .command("archive:backfill")
    .description("Idempotent archive backfills from dm_message_archive + the hot table")
    .action(async () => {
      const app = await createAppContext();
      try {
        const result = await runMessageArchiveBackfills(app);
        const swept = await runMessageArchiveProjection(app);
        console.log(JSON.stringify({ ...result, projectionAfter: swept }));
      } finally {
        await app.close();
      }
    });

  program
    .command("onlyfans-page-metadata-backfill")
    .option("--page <label>", "restrict to one page label", collectStringOption, [])
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const result = await backfillOnlyFansPageMetadata(app, {
          pageLabels: options.page,
        });

        printRows(
          [
            "page_label",
            "status",
            "username",
            "display_name",
            "avatar_url",
            "error",
          ],
          result.pages.map((page) => [
            page.pageLabel,
            page.status,
            page.username,
            page.displayName,
            page.avatarUrl,
            page.error,
          ]),
        );

        console.log("");
        console.log(`pages=${result.totalPages}`);
        console.log(`updated=${result.updatedPages}`);
        console.log(`failed=${result.failedPages}`);
      } finally {
        await app.close();
      }
    });

  // Plan §2.5: the per-page Fansly send guard. `status` reads (its `owner` is
  // `fansly_sync_engine` once the step-3 switch gave the page to the new
  // engine, sync engine design §2.7); the Docker-level confirmation releases
  // pages whose holder's container is gone (the hostnames of the running
  // containers, e.g. from `docker ps`), or the one page of a holder the
  // operator has confirmed gone (`--holder-token`).
  const sendGuard = program.command("fansly-send-guard");
  sendGuard
    .command("status")
    .action(async () => {
      const app = await createAppContext();
      try {
        const rows = await readFanslySendGuardStatus(app.db);
        printRows(
          [
            "page",
            "owner",
            "state",
            "holder",
            "holder_token",
            "source",
            "operation",
            "captured_at",
            "lease_until",
            "closed_reason",
            "last_completed_at",
            "next_u",
          ],
          rows.map((row) => [
            row.pageLabel ?? row.pageId,
            row.ownerEngine,
            row.holderToken === null ? "free" : row.leaseExpired ? "closed" : "held",
            row.holderToken === null
              ? null
              : `${row.holderRole ?? "?"}@${row.holderHost ?? "?"} pid ${row.holderPid ?? "?"}`,
            row.holderToken,
            row.holderSource,
            row.holderOperation,
            row.capturedAt,
            row.leaseUntil,
            row.closedReason,
            row.lastCompletedAt,
            row.nextU,
          ]),
        );
      } finally {
        await app.close();
      }
    });
  sendGuard
    .command("confirm-terminated")
    .description(
      "release Fansly pages whose request holder is confirmed gone at Docker level: "
      + "by the running containers' hostnames, or one holder by its token",
    )
    .option(
      "--running-hosts <hosts>",
      "comma-separated hostnames of the containers that are running; every other holder is gone",
    )
    .option(
      "--holder-token <uuid>",
      "release the one page held by this token (see `status`) once you have confirmed its process is gone: "
      + "its container is gone or started again after the holder's captured_at "
      + "(docker inspect -f '{{.State.StartedAt}}' <container>); only a holder past its lease",
    )
    .option(
      "--include-unexpired",
      "with --running-hosts: also release holders whose lease has not expired yet, if captured before --captured-before",
      false,
    )
    .option(
      "--captured-before <iso>",
      "with --include-unexpired: the instant taken on the host right before the running hostnames were listed",
    )
    .option("--dry-run", "list what would be released without writing", false)
    .action(async (options) => {
      const byHosts = options.runningHosts !== undefined;
      const byToken = options.holderToken !== undefined;
      if (byHosts === byToken) {
        throw new Error("confirm-terminated takes exactly one of --running-hosts or --holder-token");
      }
      if (byToken && (options.includeUnexpired || options.capturedBefore !== undefined)) {
        throw new Error("--include-unexpired applies to --running-hosts only; a holder token is released only past its lease");
      }
      if (Boolean(options.includeUnexpired) !== (options.capturedBefore !== undefined)) {
        throw new Error(
          "--include-unexpired and --captured-before go together: a live lease is released only for a capture "
          + "older than the listing of the running hostnames",
        );
      }
      const capturedBefore = options.capturedBefore === undefined ? null : parseDateOption(String(options.capturedBefore));
      const app = await createAppContext();
      try {
        const identity = getFanslySendGuards(app).holderIdentity();
        if (byToken) {
          const outcome = await confirmFanslySendGuardHolderTerminated(app.db, {
            token: String(options.holderToken),
            confirmer: `cli@${identity.host} pid ${identity.pid}`,
            dryRun: Boolean(options.dryRun),
          });
          printRows(
            ["page", "holder_host", options.dryRun ? "would_release" : "released"],
            [[outcome.pageLabel ?? outcome.pageId, outcome.holderHost, options.dryRun ? true : outcome.released]],
          );
          return;
        }
        const outcomes = await confirmFanslySendGuardHostsTerminated(app.db, {
          runningHosts: String(options.runningHosts).split(","),
          ownHost: identity.host,
          confirmer: `cli@${identity.host} pid ${identity.pid}`,
          includeUnexpired: Boolean(options.includeUnexpired),
          capturedBefore,
          dryRun: Boolean(options.dryRun),
        });
        printRows(
          ["page", "holder_host", options.dryRun ? "would_release" : "released"],
          outcomes.map((outcome) => [
            outcome.pageLabel ?? outcome.pageId,
            outcome.holderHost,
            options.dryRun ? true : outcome.released,
          ]),
        );
      } finally {
        await app.close();
      }
    });

  // Plan §2.5 p.3 (b) / §15 step 1: the acceptance report of the send guard,
  // read from the journal of every guarded attempt (read-only).
  sendGuard
    .command("report")
    .description(
      "per Fansly page since --since: sends by source, the smallest gap between sends and the setting, "
      + "pairs closer than the setting (must be 0), guard triggers (must be non-zero), outcomes and HTTP "
      + "statuses (429/401/403), closed periods; JSON, read-only",
    )
    .requiredOption("--since <iso>", "window start: an ISO timestamp, or a relative 30m / 1h / 2d", parseSinceOption)
    .option("--page <label>", "one Fansly page")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const report = await buildFanslySendGuardReport(app.db, {
          since: options.since as Date,
          pageLabel: options.page === undefined ? null : String(options.page),
        });
        console.log(JSON.stringify(report, null, 2));
      } finally {
        await app.close();
      }
    });

  program
    .command("ofapi:media-locators:recover")
    .description(
      "Desktop media images: rebuild media locators from journaled webhook payloads and "
        + "captured gateway responses of the last N hours. Local only: no OFAPI request, no credits",
    )
    .option("--hours <n>", "look-back window in hours (max 720)", parsePositiveInt, 48)
    .option("--limit <n>", "max rows per source", parsePositiveInt, 20000)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const { recoverOfapiMediaLocators } = await import("./services/ofapi-media-locators.ts");
        const result = await recoverOfapiMediaLocators(app, {
          hours: Math.min(options.hours, 720),
          limit: options.limit,
        });
        console.log(JSON.stringify(result));
      } finally {
        await app.close();
      }
    });

  program
    .command("ofapi-message-material-replay")
    .description("Replay captured OFAPI chat messages locally (read-only preview by default; no vendor calls)")
    .requiredOption("--page <label>", "one OnlyFans page label")
    .requiredOption("--from <date>", "inclusive capture receipt time", parseDateOption)
    .requiredOption("--to <date>", "exclusive capture receipt time", parseDateOption)
    .option("--limit <n>", "max observations to examine, 1–500", parsePositiveInt, 100)
    .option("--after-id <id>", "resume after this observation id", parsePositiveInt)
    .option("--execute", "actually materialize; default is a read-only preview")
    .action(async (options) => {
      // Local replay must not run the provider credential preflight (or its
      // accounting writes) that belongs to the full application bootstrap.
      const config = loadConfig();
      const pool = createPool(config.databaseUrl);
      const app = { db: createDb(pool), logger: createLogger(config.logLevel) };
      try {
        const stored = await findPageByLabel(app.db, options.page);
        if (!stored) throw new Error("Page not found");
        const { replayOfapiMessageMaterial } = await import("./services/ofapi-message-material-replay.ts");
        const result = await replayOfapiMessageMaterial(app, {
          pageId: stored.page.id, from: options.from, to: options.to,
          limit: options.limit, afterId: options.afterId, execute: options.execute === true,
        });
        console.log(JSON.stringify(result, null, 2));
        if (result.stoppedAt !== null) process.exitCode = 1;
      } finally {
        await pool.end();
      }
    });

  // The OnlyFans feed's cutoff (services/client-onlyfans-feed.ts): a page's
  // money moves from OFAPI to the chat extension's ChatSpace feed. The writer
  // becomes `chatspace` and the purchases, tips and ledger rows the feed
  // journaled meanwhile are applied, paired with what OFAPI already counted.
  // Idempotent; audited as admin.onlyfans_feed_take_money, source cli.
  program
    .command("onlyfans-feed:take-money")
    .description("Move an OnlyFans page's transactions writer to the ChatSpace feed and apply the money it journaled meanwhile; audited")
    .requiredOption("--page <label>", "the OnlyFans page")
    .requiredOption("--owner-user-id <id>", "the active owner on whose word the writer moves", parsePositiveInt)
    .option("--since <iso>", "apply the feed's money journaled since then (default: 48 hours ago)")
    .option("--dry-run", "change nothing: count the journaled money records only")
    .action(async (options: { page: string; ownerUserId: number; since?: string; dryRun?: boolean }) => {
      const since = options.since === undefined ? new Date(Date.now() - 48 * 60 * 60_000) : new Date(options.since);
      if (Number.isNaN(since.getTime())) throw new Error("--since takes an ISO time");
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const { takeOnlyfansFeedMoney } = await import("./services/client-onlyfans-feed.ts");
        const result = await takeOnlyfansFeedMoney(app, { pageLabel: options.page, since, dryRun: options.dryRun === true });
        if (options.dryRun !== true) {
          const { findPageSummaryByLabel } = await import("@agency_hub_core/db");
          const page = await findPageSummaryByLabel(app.db, options.page);
          await recordAudit(app, {
            source: "cli",
            actorUserId: owner.id,
            eventType: "admin.onlyfans_feed_take_money",
            platformAccountId: page?.id ?? null,
            metadata: { ...result, since: since.toISOString() },
          });
        }
        console.log(JSON.stringify({ ...result, since: since.toISOString(), dryRun: options.dryRun === true }, null, 2));
      } finally {
        await app.close();
      }
    });

  program
    .command("ofapi-transactions-backfill")
    .description("Dry-run or apply OFAPI REST transaction backfill for OFAPI-only OnlyFans pages")
    .option("--page <label>", "page label; may be repeated", collectStringOption, [])
    .requiredOption("--from <date>", "inclusive ISO start date", parseDateOption)
    .option("--to <date>", "exclusive ISO end date", parseDateOption)
    .option("--limit <n>", "OFAPI page size, max 100", parsePositiveInt, 100)
    .option("--write", "write transactions after passing eligibility gates", false)
    .action(async (options) => {
      if (options.page.length === 0) {
        throw new Error("At least one --page <label> is required");
      }

      const app = await createAppContext();
      try {
        const result = await runOfapiTransactionsBackfill(app, {
          pageLabels: options.page,
          from: options.from,
          to: options.to ?? null,
          limit: options.limit,
          mode: options.write ? "write" : "dry-run",
        });
        printOfapiTransactionsBackfillResult(result);
      } finally {
        await app.close();
      }
    });

  sync
    .option("--page <label>")
    .option("--scope <scope>", "light|followers|data|messages|posts|all", "all")
    .option("--no-wait", "queue the sync and return without waiting")
    .action(async (options) => {
      if (!options.page) {
        throw new Error("required option '--page <label>' not specified");
      }

      const app = await createAppContext();
      try {
        const route = await resolvePageRoute(app, options.page);
        const egressSummaryPromise = resolvePageEgressSummary(route);

        const boss = new PgBoss({ connectionString: app.config.databaseUrl });
        attachCliPgBossErrorLogger(boss);
        try {
          await boss.start();
          await ensureSyncQueues(boss);
          const noWait = options.wait === false || options.noWait === true;
          const request = await requestPageSync(app, boss, {
            pageLabel: options.page,
            scope: options.scope,
            reason: "manual",
          });
          printPageEgressSummary(await egressSummaryPromise);

          if (noWait) {
            console.log(`Queued ${options.scope} sync for ${options.page}`);
            return;
          }

          await waitForRequestedSyncRequests(app, {
            pageId: request.page.id,
            requests: request.requests,
          });
          console.log(`Completed ${options.scope} sync for ${options.page}`);
        } finally {
          await boss.stop().catch(() => undefined);
        }
      } finally {
        await app.close();
      }
    });

  sync
    .command("status")
    .option("--page <label>")
    .option("--watch", "watch aggregated sync monitor output")
    .option("--interval <seconds>", "watch refresh interval", parsePositiveInt, 10)
    .option("--window-hours <n>", "recent window in hours", parsePositiveInt, 24)
    .action(async (options, command) => {
      const parentOptions = command.parent?.opts() as { page?: string } | undefined;
      const page = options.page ?? parentOptions?.page;

      if (options.watch) {
        await watchSyncMonitor({
          page,
          windowHours: options.windowHours,
          intervalSeconds: options.interval,
        });
        return;
      }

      const app = await createAppContext();
      try {
        const snapshot = await getSyncMonitorSnapshot(app, {
          pageLabel: page,
          windowHours: options.windowHours,
        });
        console.log(renderSyncMonitor(snapshot));
      } finally {
        await app.close();
      }
    });

  // Fansly Sync Engine DM chains (design §8.3): `sync chain check-end-rule |
  // check-window`.
  registerSyncChainCommands(sync);
  // Fansly Sync Engine history requests (design §7.6): `sync history request |
  // status | cancel | list | eta-backtest`.
  registerSyncHistoryCommands(sync);
  // Fansly Sync Engine alerts (design §9.6): `sync alerts status | ack`.
  registerSyncAlertsCommands(sync);
  // Fansly Sync Engine read-only checks (`sync/checks/`): `sync check
  // live-hour` — a page's first hour on the engine and the combined pace audit
  // (`sync switch check` until step 4 S4-21 deleted the switch).
  registerSyncCheckCommands(sync);
  // Owner decision №8 (step-3 design S3-06): `sync excluded probe | report |
  // lift | unlift`.
  registerSyncExcludedCommands(sync);
  // The chats Fansly does not serve to a page (arena "vanished chat" §4):
  // `sync chats unavailable | note` — no request to Fansly.
  registerSyncChatsCommands(sync);
  // The session-less public account reader (arena "vanished chat" R5): `sync
  // public-lookup proxy show | set | remove` — its own egress; sends nothing.
  registerSyncPublicLookupCommands(sync);

  queue
    .command("planner-recover")
    .action(async () => {
      const app = await createAppContext();
      try {
        const jobId = await queuePlannerRecovery(app.config.databaseUrl);
        if (jobId === null) {
          console.log("sync.planner is already queued or active");
          return;
        }

        console.log(`Queued sync.planner recovery job ${jobId}`);
      } finally {
        await app.close();
      }
    });

  telegram
    .command("test")
    .action(async () => {
      const app = await createAppContext();
      try {
        const result = await sendTelegramTestMessage(app);
        await insertDeliveryAttempt(app.db, {
          kind: "test",
          status: result.status,
          messageId: result.status === "sent" ? result.messageId : null,
          error: result.status === "failed"
            ? result.error
            : result.status === "skipped"
              ? result.reason
              : null,
        });
        if (result.status === "skipped") {
          console.log("Telegram is not configured; skipping");
          process.exitCode = 1;
          return;
        }

        if (result.status === "failed") {
          console.log(`Telegram test delivery failed: ${result.error}`);
          process.exitCode = 1;
          return;
        }

        console.log(`Sent Telegram test message to ${result.chatId}`);
      } finally {
        await app.close();
      }
    });

  serviceEgress
    .command("verify")
    .requiredOption(
      "--consumer <consumer>",
      "consumer to verify: elevenlabs, telegram, or all",
      parseServiceEgressConsumer,
    )
    .action(async (options: { consumer: ServiceEgressConsumerSelection }) => {
      const app = await createAppContext();
      try {
        const results = await verifyServiceEgress(app, options.consumer);
        for (const result of results) {
          console.log(
            `${result.consumer}\troute=${result.route}\tegress_key=${result.egressKey}`
              + `\texit_ip=${result.exitIp}`,
          );
        }
      } finally {
        await app.close();
      }
    });

  telegram
    .command("report")
    .action(async () => {
      const app = await createAppContext();
      try {
        const result = await sendManualDailyRevenueTelegramReport(app);
        if (result.delivery.status === "skipped") {
          console.log("Telegram is not configured; skipping");
          return;
        }

        if (result.delivery.status === "failed") {
          console.log(`Telegram daily report delivery failed: ${result.delivery.error}`);
          return;
        }

        console.log(`Sent Telegram daily report for ${result.report?.reportDate ?? "yesterday"}`);
      } finally {
        await app.close();
      }
    });

  telegram
    .command("compare")
    .description("Hub's Telegram messages in English and Russian from one read of the same facts (the daily report, the "
      + "alert digest, the latest incidents beside what Telegram really got); reads only, sends nothing")
    .option("--incidents <n>", "how many of the latest incidents", parsePositiveInt, 20)
    .option("--images <dir>", "also render the report image in both languages into this directory")
    .option("--json", "machine-readable output")
    .action(async (options: { incidents: number; images?: string; json?: boolean }) => {
      const app = await createAppContext();
      try {
        const { compareNotificationLanguages } = await import("./services/notification-compare.ts");
        const messages = await compareNotificationLanguages(app, { incidents: options.incidents, imagesDir: options.images ?? null });
        if (options.json) {
          console.log(JSON.stringify(messages, null, 2));
          return;
        }
        for (const message of messages) {
          console.log(`\n════ ${message.what}`);
          if (message.sent !== undefined) console.log(`── sent (as Telegram got it)\n${message.sent}`);
          console.log(`── en\n${message.en}\n── ru\n${message.ru}`);
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("status")
    .option("--page <label>")
    .option("--limit <n>", "maximum number of rows", parsePositiveInt, 20)
    .option("--run <id>", "show a detailed view for one sync run", parsePositiveInt)
    .option("--since <window>", "ISO timestamp or relative window like 30m, 6h, 2d", parseSinceOption)
    .option("--watch", "watch sync activity live")
    .action(async (options) => {
      if (options.watch) {
        await watchStatus({
          page: options.page,
          limit: options.limit,
          since: options.since,
        });
        return;
      }

      const app = await createAppContext();
      try {
        if (options.run) {
          const detail = await getStatusDetail(app, options.run);
          console.log(renderStatusDetail(detail));
          return;
        }

        const rows = await listStatus(app, {
          pageLabel: options.page,
          limit: options.limit,
          since: options.since,
        });
        printRows(
          [
            "run_id",
            "page_label",
            "stream",
            "trigger",
            "status",
            "health",
            "duration",
            "request_attempts",
            "retry_attempts",
            "failed_attempts",
            "boundary_or_scan",
            "checkpoint",
            "anomalies",
          ],
          buildStatusRows(rows),
        );
      } finally {
        await app.close();
      }
    });

  program
    .command("fans")
    .requiredOption("--page <label>")
    .option("--limit <n>", "maximum number of rows", parsePositiveInt, 20)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const rows = await listFans(app, options.page, options.limit);
        printRows(
          [
            "rank",
            "username",
            "platform_user_id",
            "creator_net",
            "is_subscriber",
            "is_follower",
            "last_transaction_at",
          ],
          rows.map((row, index) => [
            index + 1,
            row.username,
            row.platform_user_id,
            formatUsdFromMills(row.total_creator_net_mills as bigint),
            row.is_subscriber,
            row.is_follower,
            row.last_transaction_at,
          ]),
        );
      } finally {
        await app.close();
      }
    });

  program
    .command("revenue")
    .requiredOption("--page <label>")
    .requiredOption("--period <period>")
    .option("--from <from>")
    .option("--to <to>")
    .action(async (options) => {
      const period = parsePeriod(options.period);
      const custom = period === "custom"
        ? requireCustomPeriod(options.from, options.to)
        : undefined;
      const app = await createAppContext();
      try {
        const breakdown = await getPageRevenueReport(app, options.page, {
          period,
          ...(custom === undefined ? {} : { custom: custom }),
        });

        const totals = new Map(
          breakdown.breakdown.map((row) => [row.canonicalType, millsFromInteger(row.netAmountMills)]),
        );

        console.log(`Page: ${options.page}`);
        printRevenueTotals(totals, {
          revenueMills: breakdown.revenueMills,
          adjustmentMills: breakdown.adjustmentMills,
          unclassifiedMills: breakdown.unclassifiedMills,
          netEarningsMills: breakdown.netEarningsMills,
        }, period);
      } finally {
        await app.close();
      }
    });

  program
    .command("followers")
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const rows = await listFollowers(app, options.page);
        for (const row of rows) {
          const followedAt = new Date(row.followed_at as string | Date).toISOString();
          console.log(`${row.username ?? row.platform_user_id} followed_at=${followedAt}`);
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("subscribers")
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const rows = await listSubscribers(app, options.page);
        for (const row of rows) {
          const endsAt = row.ends_at
            ? new Date(row.ends_at as string | Date).toISOString()
            : "unknown";
          console.log(
            `${row.username ?? row.platform_user_id} ends=${endsAt} renew=${row.auto_renew ? "on" : "off"}`,
          );
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("fan-spend")
    .requiredOption("--page <label>")
    .requiredOption("--fan <identifier>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const result = await fanSpendForPage(app, options.page, options.fan);
        if (!result) {
          console.log("Fan not found");
          return;
        }
        console.log(
          `${result.username ?? result.platform_user_id}: creator net ${
            formatUsdFromMills(result.total_creator_net_mills as bigint)
          }`,
        );
      } finally {
        await app.close();
      }
    });

  user
    .command("add")
    .requiredOption("--username <username>")
    .requiredOption("--role <role>")
    .option("--password <password>")
    .option("--password-file <file>")
    .option("--password-env <name>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const role = creatableUserRoles.find((candidate) => candidate === options.role);
        if (!role) {
          throw new Error(`Invalid role: ${options.role}. Expected one of ${creatableUserRoles.join(", ")}`);
        }

        const password = await readPasswordOption(options);
        const user = await createUserAccount(app, {
          username: options.username,
          role,
          ...(password === undefined ? {} : { password }),
        }, auditContext());

        console.log(
          `Created user ${user?.username ?? options.username} (${user?.role ?? options.role})`,
        );
      } finally {
        await app.close();
      }
    });

  user
    .command("list")
    .action(async () => {
      const app = await createAppContext();
      try {
        const users = await listUsersDetailed(app);
        printRows(
          ["id", "username", "role", "assigned_pages", "status"],
          users.map((user) => [
            user.id,
            user.username,
            user.role,
            user.assignedPages.map((page) => page.label).join(","),
            user.disabledAt ? "deactivated" : "active",
          ]),
        );
      } finally {
        await app.close();
      }
    });

  user
    .command("deactivate")
    .requiredOption("--user-id <id>", "immutable user ID from user list", parseUserId)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const result = await deactivateUser(app, {
          userId: options.userId,
        }, auditContext());
        console.log(
          `Deactivated ${options.userId} (revoked ${result.revokedDeviceTokens} `
          + `device token(s), ${result.revokedSessions} session(s))`,
        );
      } finally {
        await app.close();
      }
    });

  user
    .command("delete")
    .description("Permanently delete an account and free its login; historical attribution remains")
    .requiredOption("--user-id <id>", "immutable user ID from user list", parseUserId)
    .requiredOption("--confirm-user-id <id>", "repeat the same ID to confirm permanent account removal", parseUserId)
    .action(async (options) => {
      if (options.userId !== options.confirmUserId) {
        throw new Error("--confirm-user-id must match --user-id");
      }
      const app = await createAppContext();
      try {
        const result = await deleteUser(app, { userId: options.userId }, auditContext());
        console.log(`Deleted account ID ${options.userId}; login released. Revoked `
          + `${result.revokedDeviceTokens} device token(s), `
          + `${result.revokedSessions} session(s).`);
      } finally {
        await app.close();
      }
    });

  user
    .command("reactivate")
    .requiredOption("--user-id <id>", "immutable user ID from user list", parseUserId)
    .action(async (options) => {
      const app = await createAppContext();
      try {
        await reactivateUser(app, {
          userId: options.userId,
        }, auditContext());
        console.log(`Reactivated account ID ${options.userId}; the stored password works again. Previous sign-ins remain revoked — the person signs in again on each device.`);
      } finally {
        await app.close();
      }
    });

  user
    .command("set-password")
    .requiredOption("--user-id <id>", "immutable user ID from user list", parseUserId)
    .option("--password <password>")
    .option("--password-file <file>")
    .option("--password-env <name>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        const password = await readPasswordOption(options);
        if (password === undefined) {
          throw new Error("set-password requires --password, --password-file, or --password-env");
        }
        await setUserPassword(app, {
          userId: options.userId,
          password,
        }, auditContext());
        // This is the full reset primitive — every device token,
        // reservation and session of that person is now revoked.
        console.log(
          `Updated password for ${options.userId} — all of their sign-ins were ended`,
        );
      } finally {
        await app.close();
      }
    });

  user
    .command("assign-page")
    .requiredOption("--user-id <id>", "immutable user ID from user list", parseUserId)
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        await assignPageToUser(app, {
          userId: options.userId,
          pageLabel: options.page,
        }, auditContext());
        console.log(`Assigned ${options.userId} to ${options.page}`);
      } finally {
        await app.close();
      }
    });

  user
    .command("unassign-page")
    .requiredOption("--user-id <id>", "immutable user ID from user list", parseUserId)
    .requiredOption("--page <label>")
    .action(async (options) => {
      const app = await createAppContext();
      try {
        await unassignPageFromUser(app, {
          userId: options.userId,
          pageLabel: options.page,
        }, auditContext());
        console.log(`Unassigned ${options.userId} from ${options.page}`);
      } finally {
        await app.close();
      }
    });

  // Audited live config, for the moments an operator session must change an owner
  // setting without the console (Fansly Sync Engine plan §2.1, §2.5 p.5: set the
  // Fansly pause once, roll it back on a 429). Only live-editable keys; the write
  // path, validation and audit are the console's own (services/live-config.ts):
  // config_audit_log rows plus an audit_events row with source "cli".
  // Wall posts (docs/plans/2026-10-23-wall-posts): one page's publishing on
  // or off, as the owner's screen does it (services/publications.ts), for the
  // owner's word given in chat. The page keeps its price range, repeat
  // threshold and daily limit; turning it on clears an autostop and resolves
  // its incident; audited as admin.publication_settings, source cli, under the
  // owner who asked.
  // Chat Memory: the owner undoes a chatter's «тот же человек» (0307: the pair
  // goes back to `different`, so it is not suggested again). Prints the person
  // each account is part of afterwards — another pair may still join them.
  // Audited as admin.fan_unlink, source cli, under the owner who asked.
  program
    .command("fans:unlink")
    .description("Undo a «same person» link between two fan accounts on the owner's word; audited")
    .argument("<fan>", "platform:fanRef, e.g. fansly:438766025723355136")
    .argument("<other>", "platform:fanRef of the other account")
    .requiredOption("--owner-user-id <id>", "the active owner who asked", parsePositiveInt)
    .requiredOption("--note <why>", "the owner's word; stored in the audit row")
    .action(async (rawFan: string, rawOther: string, options: { ownerUserId: number; note: string }) => {
      const note = options.note.trim();
      if (note === "") throw new Error("--note must not be blank");
      const parse = (raw: string) => {
        const [platform, ref] = raw.split(":");
        if (!platform || !ref) throw new Error(`Expected platform:fanRef, received "${raw}"`);
        return { platform, ref };
      };
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const { findCardFan, listPersonFans, unlinkFanPair } = await import("@agency_hub_core/db");
        const [one, two] = [parse(rawFan), parse(rawOther)];
        const fan = await findCardFan(app.db, one.platform, one.ref);
        const other = await findCardFan(app.db, two.platform, two.ref);
        if (!fan || !other) throw new Error("Both accounts must be known fans");
        const unlinked = await unlinkFanPair(app.db, { fanId: fan.id, otherFanId: other.id, userId: owner.id });
        if (!unlinked) throw new Error("These two accounts have no «same» link of their own");
        await recordAudit(app, {
          source: "cli",
          actorUserId: owner.id,
          eventType: "admin.fan_unlink",
          metadata: { fanId: fan.id, otherFanId: other.id, note },
        });
        const personOf = async (fanId: number) => (await listPersonFans(app.db, fanId)).map((account) => `${account.platform}:${account.platformUserId}`);
        console.log(JSON.stringify({ unlinked: true, person: await personOf(fan.id), otherPerson: await personOf(other.id) }, null, 2));
      } finally {
        await app.close();
      }
    });

  // Wall posts: approve publications on the owner's word given in chat, as the
  // Publications screen's "Утвердить" does (services/publications.ts): each at
  // the version it is now, checked again, refused on a blocking finding. The
  // approval is the owner's, recorded under the owner who gave it, with the
  // note quoting the word; audited as admin.publication_approve, source cli.
  program
    .command("publications:approve")
    .description("Approve publications on the owner's word (the screen's Утвердить), each at the version the owner saw; audited")
    .argument("<items...>", "<id>@<version>: a publication and the version the owner saw — an edit since then is not approved")
    .requiredOption("--owner-user-id <id>", "the active owner who approved them", parsePositiveInt)
    .requiredOption("--note <why>", "the owner's word; stored in the audit row")
    .action(async (rawIds: string[], options: { ownerUserId: number; note: string }) => {
      const note = options.note.trim();
      if (note === "") throw new Error("--note must not be blank");
      // The version the owner saw, never the one read now: an agent's edit
      // between the owner's word and this command must not ride on it.
      const items = rawIds.map((raw) => {
        const match = /^([1-9][0-9]*)@([1-9][0-9]*)$/.exec(raw.trim());
        if (match === null) throw new Error(`Give each publication as <id>@<version>, the version the owner saw (got ${raw})`);
        return { id: Number(match[1]), version: Number(match[2]) };
      });
      const ids = items.map((item) => item.id);
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const results = await approvePublications(app.db, { items, userId: owner.id });
        await recordAudit(app, {
          source: "cli",
          actorUserId: owner.id,
          eventType: "admin.publication_approve",
          metadata: { ids, note, outcomes: results.map((result) => ({ id: result.id, outcome: result.outcome, reason: result.reason })) },
        });
        console.log(JSON.stringify(results, null, 2));
      } finally {
        await app.close();
      }
    });

  program
    .command("publications:page")
    .description("Turn one page's wall-post publishing on or off (the owner's screen's switch); audited")
    .argument("<pageLabel>", "the page, e.g. lilly-1")
    .requiredOption("--owner-user-id <id>", "the active owner who asked for it", parsePositiveInt)
    .requiredOption("--note <why>", "why; stored in the audit row")
    .option("--enable", "turn publishing on")
    .option("--disable", "turn publishing off")
    .action(async (pageLabel: string, options: { ownerUserId: number; note: string; enable?: boolean; disable?: boolean }) => {
      if (Boolean(options.enable) === Boolean(options.disable)) throw new Error("Pass exactly one of --enable / --disable");
      const note = options.note.trim();
      if (note === "") throw new Error("--note must not be blank");
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const page = (await listPublicationPages(app.db)).find((candidate) => candidate.label === pageLabel);
        if (!page) throw new Error(`No active page ${pageLabel}`);
        const current = await getPagePublishingSettings(app.db, page.id);
        const enabled = options.enable === true;
        const settings = await updatePublicationSettings(app.db, {
          page,
          body: {
            enabled,
            paidPriceMinMills: current.paidPriceMinMills === null ? null : millsToNumber(current.paidPriceMinMills),
            paidPriceMaxMills: current.paidPriceMaxMills === null ? null : millsToNumber(current.paidPriceMaxMills),
            repostThresholdDays: current.repostThresholdDays,
            dailyLimit: current.dailyLimit,
          },
          userId: owner.id,
        });
        if (enabled && (page.platform === "fansly" || page.platform === "onlyfans")) {
          await resolvePublishingStoppedIncident(app, { pageId: page.id, pageLabel: page.label, platform: page.platform, recoveredAt: new Date() });
        }
        await recordAudit(app, {
          source: "cli",
          actorUserId: owner.id,
          eventType: "admin.publication_settings",
          platformAccountId: page.id,
          metadata: { pageLabel: page.label, enabled, note },
        });
        console.log(JSON.stringify(settings));
      } finally {
        await app.close();
      }
    });

  // Page management (docs/plans/2026-12-10-page-management): one Fansly page's
  // own management switch (`manage_enabled`) on or off, as the owner's screen
  // does it (services/page-changes/service.ts), for the owner's word given in
  // chat. Audited as `page_manage.switch`, source `cli`, under the active owner
  // who asked, with the note stored in metadata.
  program
    .command("page-manage:page")
    .description("Turn one Fansly page's management switch (manage_enabled) on or off (the owner's screen's switch); audited")
    .argument("<pageLabel>", "the live Fansly page, e.g. lilly-1")
    .requiredOption("--owner-user-id <id>", "the active owner who asked for it", parsePositiveInt)
    .requiredOption("--note <why>", "the owner's word; stored in the audit row")
    .option("--enable", "turn page management on")
    .option("--disable", "turn page management off")
    .option("--clear-autostop", "clear a management autostop when turning it on")
    .action(async (pageLabel: string, options: { ownerUserId: number; note: string; enable?: boolean; disable?: boolean; clearAutostop?: boolean }) => {
      if (Boolean(options.enable) === Boolean(options.disable)) throw new Error("Pass exactly one of --enable / --disable");
      if (options.clearAutostop && !options.enable) throw new Error("--clear-autostop requires --enable");
      const note = options.note.trim();
      if (note === "") throw new Error("--note must not be blank");
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const page = await managedPageByLabel(app.db, pageLabel, "live");
        const state = await switchPageManage(
          app,
          page,
          { enabled: options.enable === true, clearAutostop: options.clearAutostop === true, note },
          owner.id,
          { source: "cli", actorUserId: owner.id },
        );
        console.log(JSON.stringify({
          pageLabel: state.pageLabel,
          globalEnabled: state.globalEnabled,
          manageEnabled: state.manageEnabled,
          manageAutostopReason: state.manageAutostopReason,
          dailyLimit: state.dailyLimit,
        }));
      } finally {
        await app.close();
      }
    });

  // Wall posts: a published Fansly post Hub made deleted from the wall, for
  // the owner's word given in chat (owner, 2026-10-24) — the same service as
  // the screen's «Удалить с площадки» (services/publications-fansly-delete.ts):
  // one `post_delete` command on the page's engine, sent once through its
  // browser; the outcome comes as the publication's status within minutes
  // ("withdrawn", reason deleted_after_publish, once a fresh read by its id
  // lists nothing). Audited as admin.publication_delete_post, source cli,
  // under the owner who asked.
  program
    .command("publications:delete-post")
    .description("Delete a published Fansly post Hub made from the Fansly wall (the screen's «Удалить с площадки»); audited")
    .argument("<publicationId>", "the publication, as the screen lists it", parsePositiveInt)
    .requiredOption("--owner-user-id <id>", "the active owner who asked for it", parsePositiveInt)
    .requiredOption("--note <why>", "why; stored in the audit row")
    .action(async (publicationId: number, options: { ownerUserId: number; note: string }) => {
      const note = options.note.trim();
      if (note === "") throw new Error("--note must not be blank");
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const result = await deleteFanslyPublication(app, { id: publicationId, userId: owner.id });
        const page = result.publication === null ? null : (await listPublicationPages(app.db)).find((candidate) => candidate.label === result.publication?.pageLabel) ?? null;
        await recordAudit(app, {
          source: "cli",
          actorUserId: owner.id,
          eventType: "admin.publication_delete_post",
          platformAccountId: page?.id ?? null,
          metadata: {
            pageLabel: result.publication?.pageLabel ?? null, publicationId, postRef: result.publication?.platformPostRef ?? null,
            outcome: result.outcome, reason: result.reason, note,
          },
        });
        console.log(JSON.stringify({
          id: result.id,
          outcome: result.outcome,
          reason: result.reason,
          status: result.publication?.status ?? null,
          postRef: result.publication?.platformPostRef ?? null,
          deletion: result.publication?.deletion ?? null,
        }));
        if (result.outcome !== "accepted") process.exitCode = 1;
      } finally {
        await app.close();
      }
    });

  // An agent key's capabilities widened or narrowed in place, for the owner's
  // word given in chat (owner, 2026-10-24). The same service as the dashboard's
  // "Изменить права" (services/agent-keys.ts): a live key only, the key's pages
  // stay as issued, audited as agent_key.capabilities_updated (before, after,
  // note), source cli, under the owner who asked. The key sees it on its next
  // request.
  program
    .command("agent-keys:capabilities")
    .description("Add or remove capabilities of a live agent key (its pages stay as issued); audited")
    .argument("<keyName>", "the key's name, as the dashboard lists it")
    .option("--add <capability...>", `capabilities to grant: ${AGENT_CAPABILITIES.join(", ")}`)
    .option("--remove <capability...>", "capabilities to take away")
    .requiredOption("--owner-user-id <id>", "the active owner who asked for it", parsePositiveInt)
    .requiredOption("--note <why>", "why; stored in the audit row")
    .action(async (keyName: string, options: { add?: string[]; remove?: string[]; ownerUserId: number; note: string }) => {
      const parse = (values: readonly string[] | undefined): AgentCapability[] => (values ?? []).map((value) => {
        if (!isAgentCapability(value)) {
          throw new Error(`Unknown capability ${value}. Expected one of ${AGENT_CAPABILITIES.join(", ")}`);
        }
        return value;
      });
      const add = parse(options.add);
      const remove = parse(options.remove);
      if (add.length === 0 && remove.length === 0) throw new Error("Pass --add and/or --remove");
      const both = add.filter((capability) => remove.includes(capability));
      if (both.length > 0) throw new Error(`Both added and removed: ${both.join(", ")}`);
      const note = options.note.trim();
      if (note === "") throw new Error("--note must not be blank");
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const key = (await listAgentKeys(app.db)).find((candidate) => candidate.name === keyName);
        if (!key) throw new Error(`No agent key named ${keyName}`);
        const before = canonicalCapabilities(key.capabilities);
        const after = canonicalCapabilities([...before.filter((capability) => !(remove as readonly string[]).includes(capability)), ...add]);
        const updated = await updateAgentKeyCapabilities(
          app,
          { id: key.id, capabilities: after, note },
          { source: "cli", actorUserId: owner.id },
        );
        console.log(JSON.stringify({
          name: updated.name,
          before,
          after: updated.capabilities,
          pageLabels: updated.pageLabels,
          expiresAt: updated.expiresAt,
        }));
      } finally {
        await app.close();
      }
    });

  // An agent key's pages widened or narrowed in place, for the owner's word given
  // in chat (owner, 2026-11-12), so a key that needs one more page is not issued
  // anew and installed again on its user's computer. services/agent-keys.ts: a
  // live key only, added labels resolved like issuance, a removed label must be
  // one of the key's pages, never a key left with none; audited as
  // agent_key.pages_updated (before, after, note), source cli, under the owner
  // who asked. The key sees it on its next request.
  program
    .command("agent-keys:pages")
    .description("Add or remove pages of a live agent key (its capabilities stay); audited")
    .argument("<keyName>", "the key's name, as the dashboard lists it")
    .option("--add <label...>", "page labels to grant")
    .option("--remove <label...>", "page labels to take away")
    .requiredOption("--owner-user-id <id>", "the active owner who asked for it", parsePositiveInt)
    .requiredOption("--note <why>", "why; stored in the audit row")
    .action(async (keyName: string, options: { add?: string[]; remove?: string[]; ownerUserId: number; note: string }) => {
      const add = [...new Set(options.add ?? [])];
      const remove = [...new Set(options.remove ?? [])];
      if (add.length === 0 && remove.length === 0) throw new Error("Pass --add and/or --remove");
      const both = add.filter((label) => remove.includes(label));
      if (both.length > 0) throw new Error(`Both added and removed: ${both.join(", ")}`);
      const note = options.note.trim();
      if (note === "") throw new Error("--note must not be blank");
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const key = (await listAgentKeysDetailed(app)).find((candidate) => candidate.name === keyName);
        if (!key) throw new Error(`No agent key named ${keyName}`);
        const updated = await updateAgentKeyPages(
          app,
          { id: key.id, add, remove, note },
          { source: "cli", actorUserId: owner.id },
        );
        console.log(JSON.stringify({
          name: updated.name,
          before: key.pageLabels,
          after: updated.pageLabels,
          capabilities: updated.capabilities,
          expiresAt: updated.expiresAt,
        }));
      } finally {
        await app.close();
      }
    });

  // A new key, for the owner's word given in chat. The same service as the
  // dashboard: audited as agent_key.issued, source cli, under the owner who
  // asked. The token goes to stdout this once and is stored nowhere. An agent
  // who holds a live key gets none beside it (409): its pages and capabilities
  // change in place, and the key itself is replaced with agent-keys:replace.
  program
    .command("agent-keys:issue")
    .description("Issue an agent key and print its token once; audited")
    .argument("<keyName>", "the key's name, as the dashboard will list it")
    .requiredOption("--capability <capability...>", `capabilities to grant: ${AGENT_CAPABILITIES.join(", ")}`)
    .requiredOption("--page <label...>", "the pages it reaches")
    .requiredOption("--days <days>", "days until it expires, at most 365", parsePositiveInt)
    .requiredOption("--owner-user-id <id>", "the active owner who asked for it", parsePositiveInt)
    .option("--agent <code>", "the agent person it belongs to (people registry); only a service's own key may have none")
    .action(async (keyName: string, options: { capability: string[]; page: string[]; days: number; ownerUserId: number; agent?: string }) => {
      const capabilities = options.capability.map((value) => {
        if (!isAgentCapability(value)) {
          throw new Error(`Unknown capability ${value}. Expected one of ${AGENT_CAPABILITIES.join(", ")}`);
        }
        return value;
      });
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const issued = await issueAgentKey(
          app,
          { name: keyName, capabilities, pageLabels: options.page, expiresInDays: options.days, ...(options.agent ? { agentCode: options.agent } : {}) },
          { source: "cli", actorUserId: owner.id },
        );
        console.log(JSON.stringify({
          token: issued.token,
          name: issued.key.name,
          agent: issued.key.agent?.code ?? null,
          capabilities: issued.key.capabilities,
          pageLabels: issued.key.pageLabels,
          expiresAt: issued.key.expiresAt,
        }));
      } finally {
        await app.close();
      }
    });

  // A key replaced without downtime, for the owner's word given in chat. An agent holds one live key, so a new
  // one is not issued beside it (agent-keys:issue refuses), and revoking first would stop the agent — and close
  // every session of a service that signs in with the key. The same service as the dashboard's «Выпустить на
  // замену» (services/agent-keys.ts): the new key is the same agent's with the old key's pages and capabilities
  // exactly; the old key works 24 hours more and ends by itself. Audited as agent_key.issued and
  // agent_key.replaced, source cli, under the owner who asked. The token goes to stdout this once.
  program
    .command("agent-keys:replace")
    .description("Issue a key as the replacement of an agent's live key (same agent, pages, capabilities); the old key works 24 h more; prints the token once; audited")
    .argument("<keyName>", "the live key to replace, as the dashboard lists it")
    .requiredOption("--name <newKeyName>", "the new key's own name")
    .requiredOption("--days <days>", "days until the new key expires, at most 365", parsePositiveInt)
    .requiredOption("--owner-user-id <id>", "the active owner who asked for it", parsePositiveInt)
    .action(async (keyName: string, options: { name: string; days: number; ownerUserId: number }) => {
      const name = options.name.trim();
      if (name === "") throw new Error("--name must not be blank");
      const app = await createAppContext();
      try {
        const owner = await findUserById(app.db, options.ownerUserId);
        if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
          throw new Error(`Active owner required: user ID ${options.ownerUserId}`);
        }
        const key = (await listAgentKeys(app.db)).find((candidate) => candidate.name === keyName);
        if (!key) throw new Error(`No agent key named ${keyName}`);
        const issued = await replaceAgentKey(
          app,
          { id: key.id, name, expiresInDays: options.days },
          { source: "cli", actorUserId: owner.id },
        );
        console.log(JSON.stringify({
          token: issued.token,
          name: issued.key.name,
          agent: issued.key.agent?.code ?? null,
          capabilities: issued.key.capabilities,
          pageLabels: issued.key.pageLabels,
          expiresAt: issued.key.expiresAt,
          replaced: { name: issued.replaced.name, worksUntil: issued.replaced.expiresAt },
        }));
      } finally {
        await app.close();
      }
    });

  // The owner's agent door's key (payouts plan 2026-11-24 §1.8, 0442): `act:owner`, acting as the live owner's login
  // through `/api/v1/owner-agent/call` and nothing else; issued here alone (the dashboard lists and revokes it, never
  // issues, changes or replaces one). To rotate: revoke it on the dashboard (Система → Ключи агентов), then issue another.
  // Audited as agent_key.issued, source cli, under the owner. The token goes to stdout this once (the owner's machine
  // keeps it in its owner-desk profile: `hub owner …`).
  program
    .command("owner-agent-keys:issue")
    .description("Issue the owner's agent door key (act:owner) acting as a live owner's login; prints its token once; audited")
    .argument("<keyName>", "the key's name, as the dashboard will list it")
    .requiredOption("--owner <login>", "the live owner's login the key acts as")
    .requiredOption("--days <days>", "days until it expires, at most 365", parsePositiveInt)
    .action(async (keyName: string, options: { owner: string; days: number }) => {
      const name = keyName.trim();
      if (name === "") throw new Error("<keyName> must not be blank");
      const app = await createAppContext();
      try {
        const login = await findUserByUsername(app.db, options.owner.trim().toLowerCase());
        if (!login) throw new Error(`No login ${options.owner}`);
        const issued = await issueOwnerAgentKey(
          app,
          { name, ownerLogin: options.owner, expiresInDays: options.days },
          { source: "cli", actorUserId: login.id },
        );
        console.log(JSON.stringify({
          token: issued.token,
          name: issued.key.name,
          capabilities: issued.key.capabilities,
          actsAsUserId: issued.ownerUserId,
          expiresAt: issued.key.expiresAt,
        }));
      } finally {
        await app.close();
      }
    });

  // The people registry's one-off import (an argument file from the owner's Mac; dry run unless --apply).
  registerPeopleCommands(program);
  registerMatterCheckCommands(program);
  registerCustomOrderCommands(program);

  const config = program
    .command("config")
    .description("Live-editable owner settings: read, set or clear an override (audited like the console)");

  config
    .command("get")
    .description("Print the env value, the stored override and the effective value of a live key")
    .argument("<key>", "registry key, e.g. fanslyDefaultDelayMs")
    .action(async (key: string) => {
      const app = await createAppContext();
      try {
        const state = await describeLiveConfigKey(app, key);
        console.log(`key: ${state.key} (${state.envName})`);
        console.log(`env: ${formatConfigValue(state.env)}`);
        console.log(state.override
          ? `override: ${formatConfigValue(state.override.value)} (version ${state.override.version})${
            state.overrideIgnoredReason ? ` - ignored: ${state.overrideIgnoredReason}` : ""
          }`
          : "override: none");
        console.log(`effective: ${formatConfigValue(state.effective)}`);
        if (state.lastChange) {
          console.log(`last change: ${state.lastChange.changedAt.toISOString()} by ${
            state.lastChange.userId === null ? "no user" : `user ${state.lastChange.userId}`
          }${state.lastChange.note ? ` - ${state.lastChange.note}` : ""}`);
        }
      } finally {
        await app.close();
      }
    });

  config
    .command("set")
    .description("Write an override for a live key; the console's validation and audit apply")
    .argument("<key>", "registry key, e.g. fanslyDefaultDelayMs")
    .argument("<value>", "new value; numbers and true/false are parsed by the key's type")
    .requiredOption("--note <why>", "why the value changes; stored in the audit rows")
    .option("--expected-version <n>", "fail unless the stored override is at this version (0 = none)", parseNonnegativeInt)
    .action(async (key: string, rawValue: string, options: { note: string; expectedVersion?: number }) => {
      const note = requireCliConfigNote(options.note);
      const app = await createAppContext();
      try {
        const [result] = await applyLiveConfigPatches(app, {
          patches: [{
            key,
            value: parseLiveConfigCliValue(key, rawValue),
            expectedVersion: options.expectedVersion,
          }],
          note,
          actor: { userId: null, audit: auditContext() },
        });
        console.log(`Set ${result!.key} = ${formatConfigValue(result!.value)} (override version ${result!.version}); `
          + "audited as admin.config_update, source cli");
      } finally {
        await app.close();
      }
    });

  config
    .command("clear")
    .description("Remove the override of a live key so the env value applies again; audited")
    .argument("<key>", "registry key, e.g. fanslyDefaultDelayMs")
    .requiredOption("--note <why>", "why the override goes; stored in the audit rows")
    .option("--expected-version <n>", "fail unless the stored override is at this version", parseNonnegativeInt)
    .action(async (key: string, options: { note: string; expectedVersion?: number }) => {
      const note = requireCliConfigNote(options.note);
      // The console's DELETE also clears non-live editable keys; this path stays on
      // the live set, the only keys an operator session may touch.
      assertLiveEditableConfigKey(key);
      const app = await createAppContext();
      try {
        await clearLiveConfigOverride(app, {
          key,
          expectedVersion: options.expectedVersion,
          note,
          actor: { userId: null, audit: auditContext() },
        });
        const state = await describeLiveConfigKey(app, key);
        console.log(`Cleared the ${key} override; effective value is now ${formatConfigValue(state.effective)} (env); `
          + "audited as admin.config_clear, source cli");
      } finally {
        await app.close();
      }
    });

  // Whose a sale is by the one rule, its comparison with the ledger, and the shift rows (sale-rule-cli.ts).
  registerSaleRuleCommands(program);
  // The stored shift numbers' shadow check (shift-numbers-cli.ts).
  registerShiftNumbersCommands(program);
  // The shift book: the owner's fill of its old days and its check against the live count (shift-book-check.ts).
  registerShiftBookCommands(program);
  // Temporary: Workboard's rewritten reads against their old selves, read-only (workboard-compare/).
  registerWorkboardCompareCommand(program);
  // Claims and agreements: the one-off carry-over of the ledger's decisions and questions, the pass (sale-claims-cli.ts).
  registerSaleClaimCommands(program);
  // Workboard pots: the cutover switch `pots:from` (pots-cli.ts).
  registerPotsCommands(program);
  // Chargebacks and refunds: `reversals backfill`, `reversals detect`, `reversals link`, `reversals void` (payment-reversals-cli.ts).
  registerPaymentReversalCommands(program);
  // Connection diagnostics: ChatGoose Doctor's tickets `diag:*`, the reports `connectivity:*` (client-connectivity-cli.ts).
  registerConnectivityCommands(program);
  // The test team: its seed and its (owner's word only) removal (sandbox/cli.ts).
  registerSandboxCommands(program);

  return program;
}

const isMain = process.argv[1]
  ? pathToFileURL(process.argv[1]).href === import.meta.url
  : false;

if (isMain) {
  const program = buildProgram();
  program.parseAsync(process.argv).catch((error) => {
    console.error(redactSensitiveText(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
