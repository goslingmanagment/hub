import {
  STANDING_SALE, SALE_RULE_SINCE_DAY, listActiveSaleDecisions, listCurrentReportsOfSales, listLoginPeople, listPotAutoPostHeldTransactionIds,
  listSaleClaims, listSaleDeliveries, sumActiveAbsorbedByTransactions, sumActiveDistributedByTransactions,
  type CurrentReport, type SaleClaimRow, type SaleDecisionRow, type SaleDeliveryRow, type SaleHomeShareRow, type WbMark,
} from "@agency_hub_core/db";
import type { WbSaleClaim, WbSaleDecision, WbSaleDoc, WbSaleHome, WbSaleReport, WbViewer } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { loadSaleReversalBadges, type SaleReversalBadges } from "../../services/reversal-deductions-read.ts";
import { isTeamHiddenSaleHome } from "../../services/sale-rule.ts";
import {
  countedLinesOf, datedByReport, peopleLoginsOf, reportDateOfSale, shareDayOf, type CountedLine, type PeopleLogins,
} from "../../services/share-days.ts";
import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";
import { SINCE_RULE, bigints, idsIn, idsOf, reversedSales, salesOfReports } from "../sale-keys.ts";

/** The row keeps every reader's badge, each is given theirs. */
type SaleDoc = Omit<WbSaleDoc, "reversal" | "pot"> & { reversal: SaleReversalBadges | null };
type SaleOwnerDoc = { note: string | null; pot: WbSaleDoc["pot"] };

/**
 * One sale since the rule and everything said of it. Whose it is `sale_homes` says, and only `refreshSaleHomesForDay` writes
 * that: here a share gets its day (share-days.ts) and what people and the owner did about it is put beside it. It does not
 * change by time: every deadline (a waiting PPV's, an arbiter's) is in it as a moment, and the reader compares.
 */
export const saleKind: WbKind<SaleDoc, SaleOwnerDoc | null> = {
  kind: "sale",
  lane: "work",
  stage: 3,
  schema: 1,
  since: SALE_RULE_SINCE_DAY,
  inputs: [
    { table: "transactions", keysOf: async (marks) => idsOf(marks, "rowId") },
    { table: "sale_homes", keysOf: async (marks) => idsOf(marks, "rowId") },
    { table: "sale_claims", keysOf: async (marks) => idsOf(marks, "rowId") },
    { table: "sale_owner_decisions", keysOf: async (marks) => idsOf(marks, "rowId") },
    {
      table: "sale_decision_deliveries",
      keysOf: (marks, db) => idsIn(db, sql`select transaction_id from sale_owner_decisions where id = any(${bigints(idsOf(marks, "rowId"))})`),
    },
    // A share waits in an open shift: its report day is the shift's, and a report handed in ends the wait.
    { table: "shifts", keysOf: (marks, db) => waitingIn(db, idsOf(marks, "rowId")) },
    {
      table: "shift_handins",
      keysOf: async (marks, db) => [...await salesOfReports(db, idsOf(marks, "rowId")), ...await waitingIn(db, idsOf(marks, "ref"))],
    },
    { table: "shift_handin_versions", keysOf: (marks, db) => salesOfReports(db, idsOf(marks, "rowId")) },
    {
      table: "pages",
      keysOf: (marks, db) => idsIn(db, sql`select t.id from transactions t where t.platform_account_id = any(${bigints(idsOf(marks, "rowId"))}) and ${SINCE_RULE}`),
    },
    // A chargeback names a fan of its own.
    {
      table: "fans",
      keysOf: (marks, db) => idsIn(db, sql`
        select t.id from transactions t where t.fan_id = any(${bigints(idsOf(marks, "rowId"))}) and ${SINCE_RULE}
        union select original_transaction_row_id from payment_reversals where fan_id = any(${bigints(idsOf(marks, "rowId"))})`),
    },
    {
      table: "page_fans",
      keysOf: (marks, db) => idsIn(db, sql`
        select t.id from transactions t
          join unnest(${bigints(idsOf(marks, "pageId"))}, ${bigints(idsOf(marks, "ref"))}) as m(page_id, fan_id)
            on t.fan_id = m.fan_id and t.platform_account_id = m.page_id
         where ${SINCE_RULE}`),
    },
    // A share is dated by a report handed in under any login of its person.
    {
      table: "person_logins",
      keysOf: async (marks, db) => [...await reversedSales(db), ...await idsIn(db, sql`
        select h.transaction_id from sale_homes h
         where exists (select 1 from jsonb_array_elements(h.shares) as share where (share ->> 'userId')::bigint in (
           select user_id from person_logins where person_id = any(${bigints(idsOf(marks, "rowId"))}) union all select unnest(${bigints(idsOf(marks, "userId"))})))`)],
    },
    { table: "pot_auto_post_holds", keysOf: async (marks) => idsOf(marks, "ref") },
    { table: "pot_charge_absorptions", keysOf: async (marks, db) => [...idsOf(marks, "ref"), ...await reversedSales(db)] },
    { table: "pot_distribution_parts", keysOf: async (marks) => idsOf(marks, "ref") },
    {
      table: "pot_distributions",
      keysOf: (marks, db) => idsIn(db, sql`select transaction_id from pot_distribution_parts where distribution_id = any(${bigints(idsOf(marks, "ref"))})`),
    },
    { table: "payment_reversals", keysOf: async (marks) => idsOf(marks, "ref2") },
    // Of whom a chargeback is taken back, and may still be.
    ...["reversal_deductions", "people", "pots", "pots_switch"].map((table) => ({ table, keysOf: (_marks: readonly WbMark[], db: WbRead) => reversedSales(db) })),
    // Read beside the people's logins and with a chargeback's other facts; nothing of them is in a sale.
    ...["users", "models", "custom_orders", "custom_order_payments"].map((table) => ({ table, keysOf: async () => [] })),
  ],
  async compute(db, keys) {
    const ids = keys.map(Number);
    const sales = await salesOf(db, ids);
    if (sales.length === 0) return [];
    const reports = await listCurrentReportsOfSales(db, ids);
    const decisions = await listActiveSaleDecisions(db, ids);
    const facts: SaleFacts = {
      reports,
      counted: countedLinesOf(reports),
      logins: peopleLoginsOf(await listLoginPeople(db)),
      decisions,
      deliveries: await listSaleDeliveries(db, { transactionIds: ids }),
      claims: (await listSaleClaims(db, { transactionIds: ids, limit: null })).filter((claim) => claim.state !== "withdrawn"),
      reversals: await loadSaleReversalBadges(db, ids),
    };
    const distributed = await sumActiveDistributedByTransactions(db, ids);
    const absorbed = await sumActiveAbsorbedByTransactions(db, ids);
    const held = await listPotAutoPostHeldTransactionIds(db, ids);
    return sales.map((sale) => {
      const id = Number(sale.id);
      const pageId = Number(sale.page_id);
      const note = decisions.get(id)?.note ?? null;
      const pot = distributed.has(id) || absorbed.has(id) || held.has(id)
        ? { distributedMills: distributed.get(id) ?? 0, absorbedMills: absorbed.get(id) ?? 0, held: held.has(id) } : null;
      const doc = docOf(sale, facts);
      return {
        key: String(id), pageId, userId: null, day: sale.day, doc,
        ownerDoc: note === null && pot === null ? null : { note, pot },
        // Nobody's sale is the owner's to see, and so is one the rule has not placed: it may turn out nobody's.
        audience: doc.home === null || isTeamHiddenSaleHome(doc.home.kind)
          ? { owner: true as const } : { pages: [pageId], logins: doc.home.shares.map((share) => share.userId) },
        dueAt: null,
      };
    });
  },
  allKeys: (db) => idsIn(db, sql`select t.id from transactions t where ${STANDING_SALE} and ${SINCE_RULE}`),
  forViewer({ doc, ownerDoc, pageId }, viewer): WbSaleDoc {
    // How a sale was settled is for its page's lead and for whoever has a part in it; to the rest of the page it says whose it is.
    const page = viewer.pages === null || viewer.pages.has(pageId!);
    const leads = viewer.role !== "chatter" && page;
    const inside = leads || partOf(doc, viewer);
    const { reversal } = doc;
    const status = reversal === null || !inside ? null
      : leads ? reversal.whole : reversal.own.find((one) => one.personId === viewer.personId)?.status ?? reversal.others;
    return {
      ...doc,
      // A person keeps a share from an old page, not access to the fan who bought it.
      fan: page ? doc.fan : null,
      decision: doc.decision === null ? null : { ...doc.decision, inside: inside ? doc.decision.inside : null, note: ownerDoc?.note ?? null },
      claims: doc.claims.map((claim) => (inside ? claim : { ...claim, inside: null })),
      reports: doc.reports.map((report) => (inside ? report : { ...report, inside: null })),
      reversal: status === null || page ? status : { ...status, fanName: null },
      pot: ownerDoc?.pot ?? null,
    };
  },
};

/** A share, a word, a decision or a report of the reader's own. */
function partOf(doc: SaleDoc, viewer: WbViewer): boolean {
  const people = [
    ...doc.home?.shares.map((share) => share.userId) ?? [],
    ...doc.claims.flatMap((claim) => [claim.side, claim.inside!.claimant, claim.inside!.shareWith]),
    ...doc.decision?.shares.map((share) => share.userId) ?? [],
    ...doc.decision?.inside!.deliveries.map((delivery) => delivery.userId) ?? [],
    ...doc.reports.map((report) => report.userId),
  ];
  return people.some((userId) => userId !== null && viewer.ownLogins.has(userId));
}

interface SaleFacts {
  reports: readonly CurrentReport[];
  counted: ReadonlyMap<number, readonly CountedLine[]>;
  logins: PeopleLogins;
  decisions: ReadonlyMap<number, SaleDecisionRow>;
  deliveries: readonly SaleDeliveryRow[];
  claims: readonly SaleClaimRow[];
  reversals: ReadonlyMap<number, SaleReversalBadges>;
}

function docOf(sale: SaleRecord, facts: SaleFacts): SaleDoc {
  const id = Number(sale.id);
  const decision = facts.decisions.get(id);
  const deliveries = decision === undefined ? [] : facts.deliveries.filter((one) => one.decision.id === decision.id);
  return {
    pageLabel: sale.label,
    platform: sale.platform,
    kind: sale.kind,
    at: iso(sale.occurred_at)!,
    netMills: Number(sale.net),
    fan: sale.fan_id === null ? null : { ref: sale.fan_ref, displayName: sale.display_name, username: sale.username, alias: sale.alias },
    home: sale.home === null ? null : homeOf(sale, sale.home, facts, deliveries),
    decision: decision === undefined ? null : decisionOf(decision, deliveries),
    claims: facts.claims.filter((claim) => claim.transactionId === id).map(claimOf),
    reports: facts.reports.flatMap((report) => reportsOf(report, id)),
    reversal: facts.reversals.get(id) ?? null,
  };
}

function homeOf(sale: SaleRecord, kind: string, { counted, logins }: SaleFacts, deliveries: readonly SaleDeliveryRow[]): WbSaleHome {
  const at = new Date(sale.occurred_at).getTime();
  const lines = datedByReport(at) ? counted.get(Number(sale.id)) : undefined;
  return {
    kind,
    reason: sale.reason!,
    pot: sale.pot,
    waitsUntil: iso(sale.waits_until),
    shares: sale.shares!.map((share) => shareDayOf({
      userId: share.userId, workRef: share.workRef, shiftId: share.shiftId, percent: share.percent, mills: share.mills,
    }, { delivery: deliveries.find((one) => one.recipient === share.userId), saleDay: reportDateOfSale(at), hold: share, lines, logins })),
  };
}

const decisionOf = (decision: SaleDecisionRow, deliveries: readonly SaleDeliveryRow[]): WbSaleDecision => ({
  kind: decision.kind,
  shares: decision.shares,
  pot: decision.pot,
  source: decision.source,
  saidBy: decision.saidBy,
  inside: {
    id: decision.id,
    outcome: decision.outcome,
    line: decision.line,
    decidedAt: decision.decidedAt.toISOString(),
    decidedBy: decision.decidedByUserId,
    movedBy: decision.movedByUserId,
    replaces: decision.replacesDecisionId,
    deliveries: deliveries.map((one) => ({
      userId: one.recipient, state: one.state, shiftId: one.shiftId, reportDate: one.reportDate, shiftReportDate: one.shiftReportDate, ownerSince: iso(one.ownerSince),
    })),
  },
  note: null,
});

const claimOf = (claim: SaleClaimRow): WbSaleClaim => ({
  state: claim.state,
  side: claim.sideUserId,
  inside: {
    id: claim.id, kind: claim.kind, claimant: claim.claimantUserId, statement: claim.statement, shareWith: claim.shareWithUserId,
    claimedAt: claim.claimedAt.toISOString(), answer: claim.answer, escalatedWhy: claim.escalatedWhy, decisionId: claim.decisionId,
    silenceAt: iso(claim.silenceAt), arbiterUntil: iso(claim.arbiterUntil),
  },
});

const reportsOf = (report: CurrentReport, transactionId: number): WbSaleReport[] =>
  report.lines.filter((line) => line.transactionId === transactionId).map((line) => ({
    handinId: report.handinId, shiftId: report.shiftId, userId: report.userId, reportDate: report.reportDate, version: report.version,
    submittedAt: report.submittedAt.toISOString(), disputed: line.disputed, alreadyIn: line.alreadyIn != null,
    inside: { amountMills: line.amountMills, claimedMills: line.claimedMills ?? 0, statement: line.statement },
  }));

interface SaleRecord extends Record<string, unknown> {
  id: string; page_id: string; label: string; platform: string; kind: string; occurred_at: Date | string; day: string; net: string;
  fan_id: string | null; fan_ref: string | null; display_name: string | null; username: string | null; alias: string | null;
  home: string | null; reason: string | null; pot: string | null; waits_until: Date | string | null; shares: SaleHomeShareRow[] | null;
}

async function salesOf(db: WbRead, ids: readonly number[]): Promise<SaleRecord[]> {
  const result = await db.execute<SaleRecord>(sql`
    select t.id, t.platform_account_id as page_id, p.label, p.platform, t.canonical_type::text as kind, t.occurred_at,
           to_char(t.occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day, t.creator_net_amount_mills as net,
           f.id as fan_id, f.platform_user_id as fan_ref, f.display_name, f.username, pf.page_alias as alias,
           h.home, h.reason, h.pot, h.waits_until, h.shares
      from transactions t
      join pages p on p.id = t.platform_account_id
      left join fans f on f.id = t.fan_id
      left join page_fans pf on pf.platform_account_id = t.platform_account_id and pf.fan_id = t.fan_id
      left join sale_homes h on h.transaction_id = t.id
     where t.id = any(${bigints(ids.map(String))}) and ${STANDING_SALE} and ${SINCE_RULE}`);
  return result.rows;
}

/** The sales whose shares wait in these shifts. */
const waitingIn = (db: WbRead, shiftIds: readonly string[]) => idsIn(db, sql`
  select d.transaction_id from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
   where x.shift_id = any(${bigints(shiftIds)})`);

const iso = (at: Date | string | null) => (at === null ? null : new Date(at).toISOString());
