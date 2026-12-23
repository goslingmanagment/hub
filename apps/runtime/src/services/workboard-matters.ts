import { WORKBOARD_MATTER_KINDS } from "@agency_hub_core/contracts";
import { listNotificationIncidents, listWbMistakes, type MatterOpenInput, type WbMistake } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { reconcileKindMatters } from "./matters.ts";
import { notifyOfapiGlobalIncident, resolveOfapiGlobalIncidents, WORKBOARD_ROWS_SUBKEY } from "./notification-incidents.ts";
import { WB_CATALOG, workboardKindWord } from "./workboard-words.ts";

/**
 * What of the journal of Workboard's rows (`wb_audit`) the owner hears: one matter and one alert for each kind, however many
 * of its rows are wrong, from the first mistake until the auditor has gone through the whole kind and found none
 * (apps/runtime/src/workboard/audit.ts, its one writer, once a minute). The alert waits an hour of quiet before it is
 * closed (`notificationPagingPolicyFor`), so a kind says so once an hour at most.
 */

/** A row or a day that could not be computed is tried again each minute: most are right by then. */
const RETRIED_MS = 10 * 60_000;
const PATHS_MAX = 20;

/** The kinds with something for the owner now, each with its mistakes. Pure. */
export function workboardFindings(mistakes: readonly WbMistake[], now: Date): Map<string, WbMistake[]> {
  const kinds = new Map<string, WbMistake[]>();
  for (const one of mistakes) {
    if ((one.what === "quarantine" || one.what === "failed") && now.getTime() - one.at.getTime() < RETRIED_MS) continue;
    kinds.set(one.kind, [...kinds.get(one.kind) ?? [], one]);
  }
  return kinds;
}

function matterOf(kind: string, mistakes: readonly WbMistake[]): MatterOpenInput {
  const wrong = mistakes.some((one) => one.what === "mismatch");
  return {
    key: `workboard.mismatch:${kind}`,
    kind: "workboard.mismatch",
    source: "server",
    title: kind === WB_CATALOG ? "Workboard: изменения некоторых таблиц не доходят до экранов"
      : wrong ? `Workboard разошёлся с данными: ${workboardKindWord(kind)}. Строки пересчитаны, идёт полная сверка`
        : `Workboard не может посчитать часть строк: ${workboardKindWord(kind)}`,
    object: null,
    pageIds: [],
    owner: { role: "owner" },
    money: false,
    evidence: {
      since: new Date(Math.min(...mistakes.map((one) => one.at.getTime()))).toISOString(),
      rows: new Set(mistakes.map((one) => one.key)).size,
      what: distinct(mistakes.map((one) => one.what)),
      fields: distinct(mistakes.flatMap((one) => one.paths ?? [])),
      details: distinct(mistakes.flatMap((one) => one.detail ?? [])),
    },
    link: "/system/failures?page=all",
  };
}

const distinct = (values: readonly string[]) => [...new Set(values)].sort().slice(0, PATHS_MAX);

export async function sayWorkboardMistakes(app: Pick<AppContext, "db" | "config" | "logger">, now: Date): Promise<void> {
  const findings = workboardFindings(await listWbMistakes(app.db), now);
  await reconcileKindMatters(app, {
    kinds: WORKBOARD_MATTER_KINDS,
    inputs: [...findings].map(([kind, mistakes]) => matterOf(kind, mistakes)),
    onOpenError: (error, key) => app.logger.error({ err: error, key }, "Workboard's auditor: a matter could not be opened"),
    onCloseError: (error, key) => app.logger.error({ err: error, key }, "Workboard's auditor: a matter could not be closed"),
  }, now);
  for (const [kind, mistakes] of findings) {
    const fields = distinct(mistakes.flatMap((one) => one.paths ?? one.detail ?? []));
    await notifyOfapiGlobalIncident(app, {
      kind: "capture_payload_parity", subKey: `${WORKBOARD_ROWS_SUBKEY}${kind}`,
      errorSummary: `${mistakes.length} of Workboard's rows (${kind}) are wrong or cannot be computed: ${fields.join(", ")}`,
      occurredAt: now,
    });
  }
  const latch = `capture_payload_parity:global:${WORKBOARD_ROWS_SUBKEY}`;
  const open = (await listNotificationIncidents(app.db, { status: "open" })).flatMap(({ incidentKey }) =>
    (incidentKey.startsWith(latch) ? [incidentKey.slice(latch.length)] : []));
  await resolveOfapiGlobalIncidents(app, {
    kind: "capture_payload_parity", subKeys: open.filter((kind) => !findings.has(kind)).map((kind) => `${WORKBOARD_ROWS_SUBKEY}${kind}`), recoveredAt: now,
  });
}
