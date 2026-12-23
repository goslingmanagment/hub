import { countCustomOrdersAwaitingGiving, isPersonRightHeld } from "@agency_hub_core/db";
import type { WbWaitingOrdersDoc } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import type { WbKind, WbTableInput } from "../kind.ts";
import type { WbRead } from "../read.ts";

/**
 * The custom orders paid and not given, counted by page: the line «Кастомы» of whoever acts as the team lead while no
 * person has the right «ведёт кастомы». Once somebody has it there is no row: they read their own matters instead.
 */
export const waitingOrdersKind: WbKind<WbWaitingOrdersDoc, null> = {
  kind: "waitingOrders",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    { table: "custom_orders", keysOf: async (marks) => marks.map((mark) => String(mark.pageId ?? 0)) },
    { table: "custom_order_payments", keysOf: (marks, db) => pagesOf(db, sql`o.id = any(${sql.param(marks.map((mark) => String(mark.rowId)))}::bigint[])`) },
    {
      table: "transactions",
      keysOf: (marks, db) => pagesOf(db, sql`o.id in (
        select cp.order_id from custom_order_payments cp where cp.transaction_id = any(${sql.param(marks.map((mark) => String(mark.rowId)))}::bigint[]))`),
    },
    ...(["person_rights", "person_logins", "users"] as const).map((table): WbTableInput => ({ table, keysOf: (_marks, db) => waitingPages(db) })),
  ],
  async compute(db, keys) {
    if (await isPersonRightHeld(db, "customs_lead")) return [];
    return [...await countCustomOrdersAwaitingGiving(db, keys)].map(([key, orders]) => {
      const pageId = key === "0" ? null : Number(key);
      return {
        key, pageId, userId: null, day: null, doc: { orders }, ownerDoc: null,
        audience: { owner: true, ...(pageId === null ? {} : { managedPages: [pageId] }) },
        dueAt: null,
      };
    });
  },
  allKeys: (db) => waitingPages(db),
  forViewer: (row) => row.doc,
};

const waitingPages = async (db: WbRead) => [...(await countCustomOrdersAwaitingGiving(db)).keys()];

async function pagesOf(db: WbRead, where: SQL): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`select distinct coalesce(o.page_id, 0)::text as key from custom_orders o where ${where}`);
  return result.rows.map((row) => row.key);
}
