import type { WbMark } from "@agency_hub_core/db";
import { reversalContentHash, type WbMoneyTaskDoc } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import {
  decisionsToLink, nobodySales, openNobodySales, pendingOffPlatformReports, reversalTasks, saleRecipients, storedSuggestions, unlinkedDecisions,
  waitingDecisions,
} from "../../services/owner-money-tasks.ts";
import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";
import { bigints, idsIn, idsOf, salesOfReports } from "../sale-keys.ts";

type Task = Exclude<WbMoneyTaskDoc["task"], "to">;
const named = (task: Task, ids: readonly string[]) => ids.map((id) => `${task}:${id}`);

/**
 * What waits for the owner's word about money, one row a question: «мимо площадки», the sales nobody holds, the decisions
 * with no sale, chargebacks. The rules are the old screens' own (services/owner-money-tasks.ts). All of a row is the
 * owner's: it lies in `ownerDoc`, and nobody else is even told there is one. Time changes none of them.
 */
export const moneyTaskKind: WbKind<Record<never, never>, WbMoneyTaskDoc> = {
  kind: "moneyTask",
  lane: "work",
  stage: 3,
  schema: 2,
  inputs: [
    { table: "off_platform_sales", keysOf: async (marks) => named("off", idsOf(marks, "ref")) },
    ...["shift_handins", "shift_handin_versions"].map((table) => ({
      table,
      keysOf: async (marks: readonly WbMark[], db: WbRead) => {
        const reports = idsOf(marks, "rowId");
        return [...named("off", reports), ...await ofSales(db, await salesOfReports(db, reports))];
      },
    })),
    { table: "sale_homes", keysOf: (marks, db) => ofSales(db, idsOf(marks, "rowId")) },
    { table: "sale_claims", keysOf: async (marks) => named("nobody", idsOf(marks, "rowId")) },
    {
      table: "sale_owner_decisions",
      keysOf: async (marks) => [...named("nobody", idsOf(marks, "rowId")), ...named("dec", idsOf(marks, "ref")), ...named("wait", idsOf(marks, "ref"))],
    },
    { table: "sale_decision_deliveries", keysOf: async (marks) => [...named("dec", idsOf(marks, "rowId")), ...named("wait", idsOf(marks, "rowId"))] },
    // A sale may be the one a decision of its page looks for.
    { table: "transactions", keysOf: async (marks, db) => [...await ofSales(db, idsOf(marks, "rowId")), ...await every(db, "dec")] },
    // A chargeback names a fan of its own.
    {
      table: "fans",
      keysOf: async (marks, db) => {
        const fans = bigints(idsOf(marks, "rowId"));
        return [...await every(db, "dec"), ...await ofSales(db, await idsIn(db, sql`
          select original_transaction_row_id from payment_reversals where fan_id = any(${fans})
          union select t.id from (
            select transaction_id as id from sale_homes where home in ('nobody', 'decide')
            union select d.transaction_id from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id where x.state = 'pending'
            union select original_transaction_row_id from payment_reversals where state = 'linked') as asked
            join transactions t on t.id = asked.id
           where t.fan_id = any(${fans})`))];
      },
    },
    { table: "payment_reversals", keysOf: async (marks) => named("rev", idsOf(marks, "rowId")) },
    { table: "custom_order_payments", keysOf: (marks, db) => ofReversals(db, idsOf(marks, "ref")) },
    {
      table: "custom_orders",
      keysOf: async (marks, db) => ofReversals(db, await idsIn(db, sql`select transaction_id from custom_order_payments where order_id = any(${bigints(idsOf(marks, "rowId"))})`)),
    },
    ...["reversal_deductions", "pots", "pots_switch", "pot_distributions", "pot_distribution_parts", "pot_charge_absorptions"]
      .map((table) => ({ table, keysOf: (_marks: readonly WbMark[], db: WbRead) => every(db, "rev") })),
    { table: "person_working_pages", keysOf: async () => ["to"] },
    // Read beside the sales and the deliveries; nothing of them is asked about.
    ...["page_fans", "shifts"].map((table) => ({ table, keysOf: async () => [] })),
    // Names, and who is still with us: anywhere. Rare.
    ...["people", "person_logins", "users", "pages", "models"].map((table) => ({ table, keysOf: (_marks: readonly WbMark[], db: WbRead) => everyKey(db) })),
  ],
  async compute(db, keys) {
    const asked = (task: Task) => keys.flatMap((key) => (key.startsWith(`${task}:`) ? [Number(key.slice(task.length + 1))] : []));
    const tasks: [string, WbMoneyTaskDoc][] = [];
    for (const [id, report] of await pendingOffPlatformReports(db, asked("off"))) tasks.push([`off:${id}`, { task: "off", report }]);

    const toLink = await decisionsToLink(db, asked("dec"));
    for (const [at, decision] of (await unlinkedDecisions(db, toLink)).entries()) tasks.push([`dec:${decision.id}`, { task: "dec", from: toLink[at]!.from, decision }]);

    for (const { event, deducted } of await reversalTasks(db, asked("rev"))) {
      tasks.push([`rev:${event.reversalId}`, { task: "rev", event, deducted, contentHash: reversalContentHash(event) }]);
    }

    const open = await openNobodySales(db, asked("nobody"));
    for (const { transactionId, day, sale } of await nobodySales(db, open, await storedSuggestions(db, open))) tasks.push([`nobody:${transactionId}`, { task: "nobody", day, sale }]);

    for (const decision of await waitingDecisions(db, asked("wait"))) tasks.push([`wait:${decision.decisionId}`, { task: "wait", decision }]);

    if (keys.includes("to")) tasks.push(["to", { task: "to", people: await saleRecipients(db) }]);
    return tasks.map(([key, ownerDoc]) => ({ key, pageId: null, userId: null, day: null, doc: {}, ownerDoc, audience: { owner: true }, dueAt: null }));
  },
  allKeys: (db) => everyKey(db),
  forViewer: (row) => row.ownerDoc ?? {},
};

/** What there may be a question about, of each sort; whether there is one, `compute` says. */
const EVERY: Record<Task, SQL> = {
  off: sql`select distinct handin_id from off_platform_sales where state = 'pending'`,
  dec: sql`select id from sale_owner_decisions where needs_link and state = 'active'`,
  rev: sql`select id from payment_reversals where state = 'linked'`,
  nobody: sql`select transaction_id from sale_homes where home in ('nobody', 'decide')`,
  wait: sql`select distinct decision_id from sale_decision_deliveries where state = 'pending'`,
};
const every = async (db: WbRead, task: Task) => named(task, await idsIn(db, EVERY[task]));

async function everyKey(db: WbRead): Promise<string[]> {
  const keys = ["to"];
  for (const task of Object.keys(EVERY) as Task[]) keys.push(...await every(db, task));
  return keys;
}

const ofReversals = async (db: WbRead, sales: readonly string[]) =>
  named("rev", await idsIn(db, sql`select id from payment_reversals where original_transaction_row_id = any(${bigints(sales)})`));

/** The questions about these sales. */
const ofSales = async (db: WbRead, sales: readonly string[]) => [
  ...named("nobody", sales),
  ...await ofReversals(db, sales),
  ...named("wait", await idsIn(db, sql`select id from sale_owner_decisions where transaction_id = any(${bigints(sales)})`)),
];
