import {
  listActiveSaleDecisions,
  listCurrentHandinVersions,
  listCurrentReportsOfSales,
  listHandinNames,
  listHandinSalesByIds,
  listLoginPeople,
  listMatterPageLabels,
  listOpenUnownedSales,
  listPendingOffPlatform,
  listPersonRows,
  listPersonWorkingPageRows,
  listSaleCandidates,
  listSaleClaims,
  listSaleDecisions,
  listSaleDeliveries,
  type Database,
  type HandinSaleRow,
  type SaleCandidate,
  type SaleCandidatesAsk,
  type SaleDecisionRow,
} from "@agency_hub_core/db";
import {
  formatUsdFromMills,
  moscowDayOfMs,
  type WbNobodySale,
  type WbOffPlatformReport,
  type WbReversalEvent,
  type WbSaleRecipient,
  type WbTaskSale,
  type WbUnlinkedDecision,
  type WbWaitingDecision,
} from "@agency_hub_core/shared";

import { evaluateReversalEvents, toReversalDeductionEventWire } from "./reversal-deductions-read.ts";
import { SALE_HOME_REASON_TEXT, SALE_RULE, type SaleHomeReason } from "./sale-rule.ts";
import { dayWords } from "./shift-handin-rules.ts";

/**
 * What waits for the owner's word about money: «мимо площадки», the sales nobody holds, the decisions that name no sale,
 * chargebacks. One read for Workboard's rows (workboard/kinds/moneyTask.ts) and for what the services say of the tables
 * (sale-claims.ts, reversal-deductions.ts), the whole of it or the ones named, always by the same number of queries. What is
 * decided is decided by the services, from the tables and under their locks, never by this.
 */

const DAY_MS = 86_400_000;
type SaleSuggestion = NonNullable<WbNobodySale["suggestion"]>;

const taskSaleOf = (row: HandinSaleRow): WbTaskSale => ({
  transactionId: row.transactionId, pageLabel: row.pageLabel, platform: row.platform, kind: row.kind,
  occurredAt: row.occurredAt.toISOString(), netMills: row.netMills,
  fan: { fanRef: row.fan.fanRef, name: row.fan.name, username: row.fan.username },
});

/** The login a person is given a sale by: their live one, else the lowest. */
async function loginsOfPeople(db: Database): Promise<Map<number, number>> {
  const out = new Map<number, { userId: number; live: boolean }>();
  for (const { personId, userId, live } of await listLoginPeople(db)) {
    if (personId === null) continue;
    const known = out.get(personId);
    if (known === undefined || (live && !known.live)) out.set(personId, { userId, live });
  }
  return new Map([...out].map(([personId, login]) => [personId, login.userId]));
}

// ── «Мимо площадки» ──────────────────────────────────────────────────────────

/** The reports with «мимо площадки» waiting for the owner, by report, the oldest line first. */
export async function pendingOffPlatformReports(db: Database, handinIds?: readonly number[]): Promise<Map<number, WbOffPlatformReport>> {
  const pending = await listPendingOffPlatform(db, handinIds === undefined ? {} : { handinIds });
  const names = await listHandinNames(db, pending.map((line) => line.userId));
  const versions = await listCurrentHandinVersions(db, [...new Set(pending.map((line) => line.handinId))]);
  const out = new Map<number, WbOffPlatformReport>();
  for (const line of pending) {
    const report = out.get(line.handinId) ?? {
      shiftId: line.shiftId,
      person: { userId: line.userId, name: names.get(line.userId) ?? "" },
      reportDate: line.reportDate,
      pages: line.pages,
      totalMills: versions.get(line.handinId)?.totalMills ?? 0,
      lines: [],
    };
    report.lines.push({ id: line.id, amountMills: line.amountMills, fromWhom: line.fromWhom, whatFor: line.whatFor, addedAt: line.createdAt.toISOString() });
    out.set(line.handinId, report);
  }
  return out;
}

// ── The sales nobody holds ───────────────────────────────────────────────────

export type OpenNobodySale = Awaited<ReturnType<typeof listOpenUnownedSales>>[number];

/**
 * All open unowned (`nobody` / `decide`) sales from `SALE_RULE.since`, regardless of week close (H8):
 * excludes sales already counted/claimed in a current submitted report or with an active owner decision.
 */
export async function openNobodySales(db: Database, transactionIds?: readonly number[]): Promise<OpenNobodySale[]> {
  const unowned = await listOpenUnownedSales(db, { since: new Date(SALE_RULE.since), transactionIds });
  const ids = unowned.map((sale) => sale.transactionId);
  const counted = new Set((await listCurrentReportsOfSales(db, ids)).flatMap((report) => report.lines
    .filter((line) => line.transactionId !== null && (line.amountMills > 0 || (line.claimedMills ?? 0) > 0)).map((line) => line.transactionId!)));
  const decided = await listActiveSaleDecisions(db, ids);
  const claimed = new Set((await listSaleClaims(db, { transactionIds: ids, states: ["asked", "owner", "agreed"], limit: null })).map((one) => one.transactionId));
  return unowned.filter((sale) => !counted.has(sale.transactionId) && !decided.has(sale.transactionId) && !claimed.has(sale.transactionId));
}

/** The open sales as the owner reads them; null — its transaction no longer stands. `suggested` — whom Hub names for the ones no shift held. */
export async function nobodySales(
  db: Database, open: readonly OpenNobodySale[], suggested: ReadonlyMap<number, SaleSuggestion | null>,
): Promise<Array<{ transactionId: number; day: string; sale: WbNobodySale | null }>> {
  const rows = new Map((await listHandinSalesByIds(db, open.map((sale) => sale.transactionId))).map((row) => [row.transactionId, row]));
  return open.map(({ transactionId, day, home, reason }) => {
    const row = rows.get(transactionId);
    return {
      transactionId,
      day,
      sale: row === undefined ? null : {
        ...taskSaleOf(row),
        home,
        words: home === "decide" ? "держали несколько смен, фану никто из них не писал" : SALE_HOME_REASON_TEXT[reason as SaleHomeReason] ?? reason,
        suggestion: suggested.get(transactionId) ?? null,
      },
    };
  });
}

/** The suggestions as the day's refresh wrote them beside the homes (`suggested_person_id`). */
export async function storedSuggestions(db: Database, open: readonly OpenNobodySale[]): Promise<Map<number, SaleSuggestion>> {
  const named = open.filter((sale) => sale.home === "nobody" && sale.reason === "no_holder" && sale.suggestedPersonId !== null);
  if (named.length === 0) return new Map();
  const people = new Map((await listPersonRows(db)).map((person) => [person.id, person]));
  const logins = await loginsOfPeople(db);
  return new Map(named.flatMap((sale) => {
    const person = people.get(sale.suggestedPersonId!);
    const userId = logins.get(sale.suggestedPersonId!);
    return person === undefined || userId === undefined ? [] : [[sale.transactionId, { personId: person.id, userId, code: person.code, name: person.displayName }] as const];
  }));
}

/** Whom the owner may give a sale to: the chat team's people at work, by name. */
export async function saleRecipients(db: Database): Promise<WbSaleRecipient[]> {
  const people = await listPersonRows(db);
  const logins = await loginsOfPeople(db);
  const pages = await listPersonWorkingPageRows(db);
  return people
    .filter((person) => person.kind === "human" && (person.role === "chatter" || person.role === "team_lead") && person.state === "working" && logins.has(person.id))
    .map((person) => ({
      userId: logins.get(person.id)!,
      code: person.code,
      name: person.displayName,
      workingPageLabels: pages.filter((page) => page.personId === person.id).map((page) => page.label),
    }));
}

/** Active unapplied `split` decisions still waiting for a recipient's shift report («ждёт отчёта»), the newest first. */
export async function waitingDecisions(db: Database, decisionIds?: readonly number[]): Promise<WbWaitingDecision[]> {
  const pending = await listSaleDeliveries(db, { pendingOnly: true, linkedOnly: true, ...(decisionIds === undefined ? {} : { decisionIds }) });
  const waiting = new Map<number, { decision: SaleDecisionRow; recipients: Set<number> }>();
  for (const { decision, recipient } of pending) {
    const known = waiting.get(decision.id);
    if (known === undefined) waiting.set(decision.id, { decision, recipients: new Set([recipient]) });
    else known.recipients.add(recipient);
  }
  if (waiting.size === 0) return [];
  const sales = new Map((await listHandinSalesByIds(db, pending.map(({ decision }) => decision.transactionId!))).map((sale) => [sale.transactionId, sale]));
  const names = await listHandinNames(db, pending.map((one) => one.recipient));
  const people = new Map((await listPersonRows(db)).map((person) => [person.id, person]));
  const personOf = new Map((await listLoginPeople(db)).flatMap(({ userId, personId }) => {
    const person = personId === null ? undefined : people.get(personId);
    return person === undefined ? [] : [[userId, person] as const];
  }));
  return [...waiting.values()].flatMap(({ decision, recipients }) => {
    const sale = sales.get(decision.transactionId!);
    if (sale === undefined) return [];
    return [{
      decisionId: decision.id,
      ...taskSaleOf(sale),
      recipients: decision.shares.filter((share) => recipients.has(share.userId)).map((share) => ({
        userId: share.userId,
        name: names.get(share.userId) ?? `#${share.userId}`,
        code: personOf.get(share.userId)?.code ?? null,
        isLeft: personOf.get(share.userId)?.state === "left",
        percent: share.percent,
      })),
      decidedAt: decision.decidedAt.toISOString(),
      note: decision.note,
    }];
  });
}

// ── Decisions carried over from the ledger, tied to no sale ──────────────────

/** `from` — the moment it speaks of: the owner is not asked before it (`decisionAsked`). */
export interface DecisionToLink {
  decision: SaleDecisionRow;
  pageLabel: string | null;
  from: string | null;
  candidates: SaleCandidate[];
}

/** What an unlinked decision says of its sale; null — it assigns a share and says too little to look for one. */
function sayingOf(decision: SaleDecisionRow, labelOf: ReadonlyMap<number, string>): { pageLabel: string | null; from: string | null; ask: SaleCandidatesAsk | null } | null {
  const ref = decision.ledgerRef ?? {};
  const refLabel = typeof ref.pageLabel === "string" ? ref.pageLabel : null;
  const pageLabel = decision.pageId === null ? refLabel : labelOf.get(decision.pageId) ?? null;
  const fan = typeof ref.fanRef === "string" && ref.fanRef.trim() ? ref.fanRef : null;
  const netMills = typeof ref.netMills === "number" && ref.netMills > 0 ? ref.netMills : null;
  const paidAt = typeof ref.occurredAt === "string" ? Date.parse(ref.occurredAt) : NaN;
  const dated = Number.isFinite(paidAt);
  const assignsShare = decision.kind === "split";
  // Older agreements sometimes only name a fan and a price. Other purchases by that fan
  // are not evidence. An exact match can arrive later than the old two-day picker window.
  const quote = assignsShare && !dated && !ref.transactionRef;
  if (quote && (fan === null || netMills === null)) return null;
  const around = dated ? new Date(paidAt) : decision.saidAt ?? decision.decidedAt;
  return {
    pageLabel,
    from: assignsShare && dated ? around.toISOString() : null,
    ask: pageLabel === null ? null : {
      id: decision.id, pageLabel, fan, netMills: assignsShare ? netMills : null, around,
      from: new Date(around.getTime() - 10 * DAY_MS), to: quote ? null : new Date(around.getTime() + 2 * DAY_MS),
    },
  };
}

/** The owner matter and its picker follow the same open decisions. A receipt ends the task
 * even if the historical link is still missing. The owner can still supply that link by id. */
export async function decisionsToLink(db: Database, decisionIds?: readonly number[]): Promise<DecisionToLink[]> {
  const decisions = await listSaleDecisions(db, { needsLink: true, open: true, ...(decisionIds === undefined ? {} : { ids: decisionIds }) });
  if (decisions.length === 0) return [];
  const { labelOf } = await listMatterPageLabels(db);
  const said = decisions.flatMap((decision) => {
    const saying = sayingOf(decision, labelOf);
    return saying === null ? [] : [{ decision, ...saying }];
  });
  const found = await listSaleCandidates(db, said.flatMap(({ ask }) => ask ?? []), 12);
  return said.map(({ decision, pageLabel, from }) => ({ decision, pageLabel, from, candidates: found.get(decision.id) ?? [] }))
    .filter(({ decision, candidates }) => decision.kind !== "split" || candidates.length > 0);
}

export async function unlinkedDecisions(db: Database, asked: readonly DecisionToLink[]): Promise<WbUnlinkedDecision[]> {
  const names = await listHandinNames(db, asked.flatMap(({ decision }) => decision.shares.map((share) => share.userId)));
  return asked.map(({ decision, pageLabel, candidates }) => ({
    id: decision.id,
    ledgerDecisionId: decision.ledgerDecisionId,
    pageLabel,
    words: ledgerWords(decision.ledgerRef ?? {}, decision.note),
    saidBy: decision.saidBy,
    shares: decision.shares.map((share) => ({ userId: share.userId, name: names.get(share.userId) ?? `#${share.userId}`, percent: share.percent })),
    kind: decision.kind,
    candidates: candidates.map((one) => ({
      transactionId: one.transactionId, pageLabel: one.pageLabel, platform: one.platform, kind: one.kind,
      occurredAt: one.occurredAt.toISOString(), netMills: one.netMills, fan: { fanRef: one.fanRef, name: one.fanName, username: one.fanUsername },
    })),
  }));
}

/** The words that name a sale not tied yet, in one line: the fan's reference, the amount, the day, why (the decision's note). */
function ledgerWords(ref: Record<string, unknown>, note: string | null = null): string {
  const parts = [
    typeof ref.fanRef === "string" && ref.fanRef !== "" ? ref.fanRef : null,
    typeof ref.netMills === "number" ? formatUsdFromMills(ref.netMills) : null,
    typeof ref.occurredAt === "string" && !Number.isNaN(Date.parse(ref.occurredAt)) ? `${dayWords(moscowDayOfMs(Date.parse(ref.occurredAt)))}` : null,
    note !== null && note !== "" ? note.slice(0, 200) : null,
  ];
  return parts.filter((part): part is string => part !== null).join(", ");
}

// ── Chargebacks and refunds ──────────────────────────────────────────────────

/** The linked chargebacks and refunds something may be taken back for, the oldest first. `deducted` — whom something of it is taken back of now, by code. */
export async function reversalTasks(db: Database, eventIds?: readonly number[]): Promise<Array<{ event: WbReversalEvent; deducted: string[] }>> {
  return (await evaluateReversalEvents(db, { ...(eventIds === undefined ? {} : { eventIds }), includeComments: true }))
    .filter((item) => item.inScope)
    .map((item) => ({ item, event: toReversalDeductionEventWire(item) }))
    .map(({ item, event }) => ({
      event: { ...event, targets: event.targets.map((target) => ({ ...target, quote: null })) },
      deducted: item.activeDeductions.flatMap((row) => (row.target === "person" && row.personCode !== null ? [row.personCode] : [])),
    }));
}
