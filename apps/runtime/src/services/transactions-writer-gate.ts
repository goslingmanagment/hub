import { getPageTransactionsWriterInfo } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { notifyWrongTransactionsWriterIncident } from "./notification-incidents.ts";

/**
 * `chatspace`: the OnlyFans feed from the chat extension on OnlyMonster
 * ChatSpace (services/client-onlyfans-feed.ts), the page's writer once OFAPI
 * is gone (`onlyfans-feed:take-money`).
 */
export type TransactionsWriter = "onlymonster" | "ofapi" | "fansly" | "chatspace";

export class WrongTransactionsWriterError extends Error {
  readonly platformAccountId: number;
  readonly attemptedWriter: TransactionsWriter;
  readonly assignedWriter: string | null;

  constructor(input: {
    platformAccountId: number;
    attemptedWriter: TransactionsWriter;
    assignedWriter: string | null;
  }) {
    super(
      `Transactions writer '${input.attemptedWriter}' refused for page ${input.platformAccountId}: ` +
        `assigned writer is ${input.assignedWriter ? `'${input.assignedWriter}'` : "unassigned"}`,
    );
    this.name = "WrongTransactionsWriterError";
    this.platformAccountId = input.platformAccountId;
    this.attemptedWriter = input.attemptedWriter;
    this.assignedWriter = input.assignedWriter;
  }
}

/**
 * Single-writer gate. Every transactions write path calls this before
 * writing a chunk/batch for a page; a mismatch opens an incident and THROWS —
 * the caller's chunk fails loudly and retries, never a silent skip. NULL
 * writer refuses everyone (writers are assigned page-by-page).
 */
export async function assertPageTransactionsWriter(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: {
    platformAccountId: number;
    attemptedWriter: TransactionsWriter;
  },
) {
  const page = await getPageTransactionsWriterInfo(app.db, input.platformAccountId);
  const assignedWriter = page?.transactionsWriter ?? null;
  if (page && assignedWriter === input.attemptedWriter) {
    return;
  }

  await notifyWrongTransactionsWriterIncident(app, {
    platformAccountId: input.platformAccountId,
    pageLabel: page?.label ?? null,
    platform: page?.platform ?? null,
    attemptedWriter: input.attemptedWriter,
    assignedWriter,
  });
  throw new WrongTransactionsWriterError({
    platformAccountId: input.platformAccountId,
    attemptedWriter: input.attemptedWriter,
    assignedWriter,
  });
}

/**
 * The one exception to the single writer (0454): OFAPI's chargebacks reconcile may write a page's REVERSALS — only
 * negative rows, only of a sale the page already counts, only through the reversal writer — beside the page's own
 * writer, when that writer is one of these.
 */
export const REVERSAL_CONTRIBUTORS: Readonly<Record<"ofapi", readonly TransactionsWriter[]>> = Object.freeze({
  ofapi: Object.freeze(["ofapi", "chatspace"] as const),
});

/** The page labels of a CSV switch (`ofapiReversalPages`), exact and trimmed. Pure. */
export function reversalPageLabels(csv: string | null | undefined): Set<string> {
  return new Set((csv ?? "").split(",").map((label) => label.trim()).filter((label) => label.length > 0));
}

/**
 * Whether a reversal contributor may write the page's reversals now. A writer outside REVERSAL_CONTRIBUTORS stands
 * the contributor down (no incident: the page is someone else's); an unassigned page is a defect — it opens the
 * writer incident and THROWS, as the gate above; a page not switched on (`enabledLabels`) is skipped.
 */
export async function assertPageReversalContributor(
  app: Pick<AppContext, "config" | "db" | "logger">,
  input: { platformAccountId: number; attemptedWriter: "ofapi"; enabledLabels: ReadonlySet<string> | null },
): Promise<{ allowed: true; writer: TransactionsWriter } | { allowed: false; reason: string }> {
  const page = await getPageTransactionsWriterInfo(app.db, input.platformAccountId);
  const assignedWriter = page?.transactionsWriter ?? null;
  if (page === null || assignedWriter === null) {
    await notifyWrongTransactionsWriterIncident(app, {
      platformAccountId: input.platformAccountId,
      pageLabel: page?.label ?? null,
      platform: page?.platform ?? null,
      attemptedWriter: input.attemptedWriter,
      assignedWriter,
    });
    throw new WrongTransactionsWriterError({
      platformAccountId: input.platformAccountId,
      attemptedWriter: input.attemptedWriter,
      assignedWriter,
    });
  }
  if (!(REVERSAL_CONTRIBUTORS[input.attemptedWriter] as readonly string[]).includes(assignedWriter)) {
    return { allowed: false, reason: `writer_${assignedWriter}` };
  }
  if (input.enabledLabels !== null && !input.enabledLabels.has(page.label)) {
    return { allowed: false, reason: "reversals_off" };
  }
  return { allowed: true, writer: assignedWriter as TransactionsWriter };
}
