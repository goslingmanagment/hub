import type { AgentSaleDecisionsFeedResponse } from "@agency_hub_core/contracts";
import {
  holdSaleDecisionChanges,
  listAppealedPersons,
  listHandinPeopleOfUsers,
  listMatterPageLabels,
  listSaleDecisionChangesAfter,
  listSaleDecisionChangesHeld,
  listSaleDecisions,
  listSaleDeliveries,
  placeSaleDecisionChanges,
  releaseSaleDecisionChangesHeld,
  type SaleDecisionChangeRow,
  type SaleDecisionRow,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { testPageIds } from "./sandbox/realm.ts";

/**
 * The decisions feed (review R2b-B): every change of a decision about whose a sale is, after a cursor, in the order the
 * feed placed it — what the ledger follows instead of keeping a second writer: a pot's sale (kind pot, the pot named by
 * the ledger's slug), a nobody's sale given to a person (owner, split), a report line's agreement (kind, shares, who
 * said it, the note). The changes are written by the decisions' own trigger (0409) whoever the writer is; a change gets
 * its place only once committed, after every place given before, so a cursor never passes one committed late. A change
 * of a decision on a page outside the key's pages is held back for the key and listed until it may read it; then it
 * gets a new place at the end of the feed and comes through the cursor, so an answer that is lost is asked again and
 * brings it again. The structured fields carry no fan's name — the sale is named by Hub's id and its page; `note` is
 * the team's free text, served as written (it may name the fan; a fan's erasure clears it).
 */

type FeedApp = Pick<AppContext, "db">;

function kindOf(decision: Pick<SaleDecisionRow, "kind" | "shares">): AgentSaleDecisionsFeedResponse["changes"][number]["decision"]["kind"] {
  if (decision.kind === "nobody") return "exclude";
  if (decision.kind === "split") return decision.shares.length === 1 && decision.shares[0]!.percent === 100 ? "owner" : "split";
  return decision.kind;
}

export async function readSaleDecisionsFeed(
  app: FeedApp,
  input: { pageIds: readonly number[]; since?: string | undefined; limit: number; agentKeyId?: number | undefined; realm?: "live" | "test" },
  now: Date = new Date(),
): Promise<AgentSaleDecisionsFeedResponse> {
  const { db } = app;
  const afterSeq = input.since === undefined ? 0 : Number(input.since);
  // What was held back for the key and it may read now gets its new place first: this read serves it by the cursor.
  if (input.agentKeyId !== undefined) await releaseSaleDecisionChangesHeld(db, { agentKeyId: input.agentKeyId, pageIds: input.pageIds });
  await placeSaleDecisionChanges(db);
  const placed = await listSaleDecisionChangesAfter(db, { afterSeq, limit: input.limit });
  // A decision about a test page is no key's (sandbox/realm.ts): dropped BEFORE the held list (a held change fails the
  // ledger's check «дайте ключу эти страницы»). The cursor still moves past it.
  const testPages = await testPageIds(app);
  // The reader's realm: a live key's are the live agency's; the test team's checker reads only test pages' changes.
  const live = (change: SaleDecisionChangeRow) =>
    (change.pageId !== null && testPages.has(change.pageId)) === (input.realm === "test");
  const fresh = { ...placed, changes: placed.changes.filter(live) };
  const readable = (change: SaleDecisionChangeRow) => change.pageId !== null && input.pageIds.includes(change.pageId);
  let held = fresh.changes.filter((change) => !readable(change));
  if (input.agentKeyId !== undefined) {
    await holdSaleDecisionChanges(db, { agentKeyId: input.agentKeyId, changeIds: held.map((change) => change.id) });
    held = (await listSaleDecisionChangesHeld(db, input.agentKeyId)).filter((change) => live(change) && !readable(change));
  }
  const served = fresh.changes.filter(readable);
  const decisions = new Map((await listSaleDecisions(db, { ids: [...new Set([...served, ...held].map((change) => change.decisionId))] })).map((one) => [one.id, one]));
  const deliveries = await listSaleDeliveries(db, { decisionIds: [...new Set(served.map((change) => change.decisionId))] });
  const appliedDeliveriesByDecision = new Map<number, Array<{ recipient: number; reportDate: string; shiftId: number | null }>>();
  const pendingDeliveriesByDecision = new Map<number, Array<{ recipient: number; reportDate: string | null; ownerSince: Date | null }>>();
  for (const row of deliveries) {
    if (row.state === "applied" && row.reportDate !== null) {
      const list = appliedDeliveriesByDecision.get(row.decision.id) ?? [];
      list.push({ recipient: row.recipient, reportDate: row.reportDate, shiftId: row.shiftId });
      appliedDeliveriesByDecision.set(row.decision.id, list);
    }
    if (row.state === "pending") {
      const list = pendingDeliveriesByDecision.get(row.decision.id) ?? [];
      // The open shift it is bound to now (its living, not handed-in shift), by that shift's report date now.
      list.push({ recipient: row.recipient, reportDate: row.shiftId === null ? null : row.shiftReportDate, ownerSince: row.ownerSince });
      pendingDeliveriesByDecision.set(row.decision.id, list);
    }
  }
  const userIds = [
    ...[...decisions.values()].flatMap((one) => [...one.shares.map((share) => share.userId), ...(one.appliedUserId === null ? [] : [one.appliedUserId])]),
    ...deliveries.map((row) => row.recipient),
  ];
  const codes = await listHandinPeopleOfUsers(db, userIds);
  // An open dispute or appeal of the sale waiting for the decider: every person of it, both sides.
  const appealed = await listAppealedPersons(db, [...new Set(served.flatMap((change) => {
    const transactionId = decisions.get(change.decisionId)?.transactionId ?? null;
    return transactionId === null ? [] : [transactionId];
  }))]);
  /** How a waiting share lands: the owner's (left, or handed to him), an old-way post, else the person's next shift. */
  const landsWith = (recipient: number, ownerSince: Date | null): "next_shift" | "owner" | "post" => {
    const person = codes.get(recipient);
    if (person?.state === "left" || ownerSince !== null) return "owner";
    return person?.submitsShiftSince == null ? "post" : "next_shift";
  };
  const pages = await listMatterPageLabels(db);
  const labelOf = (decision: SaleDecisionRow) => (decision.pageId === null
    ? (typeof decision.ledgerRef?.pageLabel === "string" ? decision.ledgerRef.pageLabel : null)
    : pages.labelOf.get(decision.pageId) ?? null);
  return {
    changes: served.map((change) => {
      const decision = decisions.get(change.decisionId)!;
      return {
        seq: change.seq,
        change: change.change,
        at: change.at.toISOString(),
        decision: {
          id: decision.id,
          transactionId: decision.transactionId,
          pageLabel: labelOf(decision),
          kind: kindOf(decision),
          shares: decision.shares.map((share) => ({ person: codes.get(share.userId)?.code ?? null, userId: share.userId, percent: share.percent })),
          pot: decision.kind === "pot" ? decision.pot : null,
          outcome: decision.outcome,
          ruleHome: decision.ruleHome,
          state: decision.state,
          source: decision.source,
          saidBy: decision.saidBy,
          saidAt: decision.saidAt?.toISOString() ?? null,
          decidedAt: decision.decidedAt.toISOString(),
          note: decision.note,
          applied: decision.appliedAt === null || decision.appliedReportDate === null ? null
            : { person: decision.appliedUserId === null ? null : codes.get(decision.appliedUserId)?.code ?? null, reportDate: decision.appliedReportDate },
          appliedDeliveries: (appliedDeliveriesByDecision.get(decision.id) ?? []).map((row) => ({
            person: codes.get(row.recipient)?.code ?? null,
            userId: row.recipient,
            reportDate: row.reportDate,
            shiftId: row.shiftId,
          })),
          pendingDeliveries: (pendingDeliveriesByDecision.get(decision.id) ?? []).map((row) => ({
            person: codes.get(row.recipient)?.code ?? null,
            userId: row.recipient,
            since: decision.decidedAt.toISOString(),
            reportDate: row.reportDate,
            landsWith: landsWith(row.recipient, row.ownerSince),
          })),
          appealedPersons: decision.transactionId === null ? [] : appealed.get(decision.transactionId) ?? [],
          ledgerDecisionId: decision.ledgerDecisionId,
        },
      };
    }),
    held: held.map((change) => {
      const decision = decisions.get(change.decisionId);
      return { seq: change.seq, decisionId: change.decisionId, pageLabel: decision === undefined ? null : labelOf(decision), reason: "page_outside_key" as const };
    }),
    next: String(placed.changes.at(-1)?.seq ?? afterSeq),
    // `limit` counts places, held ones too: a page may carry fewer changes than asked while places follow.
    more: fresh.more,
    serverNow: now.toISOString(),
  };
}
