import { listShownCustomFindingIds, listShownCustomFindings, loadTeamFacts, type CustomFindingRow, type WbMark } from "@agency_hub_core/db";
import { CUSTOM_FINDING_DISMISSED_DAYS, type WbFindingDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { findingDocOf } from "../../services/custom-orders/docs.ts";
import { customPagesOf } from "../../services/custom-orders/leaders.ts";
import { bigints, chatFansOf, keysIn, rowIdsOf, texts } from "../keys.ts";
import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

const DISMISSED_MS = CUSTOM_FINDING_DISMISSED_DAYS * 86_400_000;
const dismissedSince = (now: Date) => new Date(now.getTime() - DISMISSED_MS);

/**
 * The customs with no order the board shows: the open ones, and those an agent dismissed in the last two weeks. What an agent
 * said of an open one stands while the fan's chat, sales and orders are as it saw them, so all of those lead here.
 */
export const findingKind: WbKind<WbFindingDoc, null> = {
  kind: "finding",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    {
      // Another open one of the same fan is of what an agent saw.
      table: "custom_findings",
      keysOf: async (marks, db) => [...rowIdsOf(marks), ...await keysIn(db, sql`
        select id as key from custom_findings where status = 'open' and page_id = any(${bigints(marks.map((mark) => mark.pageId))})`)],
    },
    { table: "object_events", keysOf: async (marks) => marks.flatMap((mark) => (mark.ref === "custom_finding" ? [mark.ref2!] : [])) },
    { table: "fans", keysOf: (marks, db) => keysIn(db, sql`select id as key from custom_findings where fan_id = any(${bigints(rowIdsOf(marks))})`) },
    ...["custom_orders", "page_dm_threads", "transactions"].map((table) => (
      { table, keysOf: (marks: readonly WbMark[], db: WbRead) => openOf(db, marks.map((mark) => ({ pageId: mark.pageId, fanId: mark.ref }))) })),
    { table: "message_archive", keysOf: (marks, db) => openInChats(db, marks.map((mark) => ({ pageId: mark.pageId, chat: mark.ref }))) },
    ...["message_media_offers", "media_orders"].map((table) => ({ table, keysOf: (marks: readonly WbMark[], db: WbRead) => openOfMessages(db, table, marks) })),
    {
      table: "page_dm_messages",
      keysOf: async (marks, db) => openOf(db, (await db.execute<{ page_id: string; fan_id: string | null }>(sql`
        select platform_account_id as page_id, fan_id from page_dm_threads where id = any(${bigints(marks.map((mark) => mark.ref))})`)).rows
        .map((row) => ({ pageId: row.page_id, fanId: row.fan_id }))),
    },
    // The page's label, and who leads its check.
    ...["pages", "people", "person_logins", "team_roles", "users"].map((table) => (
      { table, keysOf: async (_marks: unknown, db: WbRead, now: Date) => shownIds(db, now) })),
    // Read with the finding and the team; nothing of them is in the row.
    ...["agent_keys", "models", "person_working_pages"].map((table) => ({ table, keysOf: async () => [] })),
  ],
  async compute(db, keys, now) {
    const [findings, facts] = await Promise.all([
      listShownCustomFindings(db, { ids: keys.map(Number), dismissedSince: dismissedSince(now) }),
      loadTeamFacts(db),
    ]);
    const checkers = new Map(customPagesOf(facts).map((page) => [page.id, page.checkUserId]));
    return findings.map((finding) => {
      const checker = finding.pageId === null ? null : checkers.get(finding.pageId) ?? null;
      return {
        key: String(finding.id),
        pageId: finding.pageId,
        userId: null,
        day: null,
        doc: findingDocOf(finding),
        ownerDoc: null,
        // `mayResolveCustomFinding`: whoever sees every page's customs, and the leader of the page's check.
        audience: { customsPages: [], ...(checker !== null && { logins: [checker] }) },
        dueAt: findingDueAt(finding),
      };
    });
  },
  allKeys: shownIds,
  forViewer: (row) => row.doc,
};

/** When a dismissed one leaves the board. */
export const findingDueAt = (finding: Pick<CustomFindingRow, "status" | "resolvedAt">): Date | null =>
  (finding.status !== "dismissed" || finding.resolvedAt === null ? null : new Date(finding.resolvedAt.getTime() + DISMISSED_MS + 1));

async function shownIds(db: WbRead, now: Date): Promise<string[]> {
  return (await listShownCustomFindingIds(db, { dismissedSince: dismissedSince(now) })).map(String);
}

/** The open findings of these fans on these pages. */
async function openOf(db: WbRead, fans: readonly { pageId: string | number | null; fanId: string | null }[]): Promise<string[]> {
  if (fans.length === 0) return [];
  return keysIn(db, sql`
    select c.id as key from custom_findings c join unnest(${bigints(fans.map((one) => one.pageId))}, ${bigints(fans.map((one) => one.fanId))}) as m(page_id, fan_id)
      on m.page_id = c.page_id and m.fan_id = c.fan_id where c.status = 'open'`);
}

const openInChats = async (db: WbRead, chats: Parameters<typeof chatFansOf>[1]): Promise<string[]> => openOf(db, await chatFansOf(db, chats));

/** Of the messages the marks name: an offer's by `ref2` (its own word on the chat may be empty), a purchase's by `ref`. */
async function openOfMessages(db: WbRead, table: string, marks: readonly WbMark[]): Promise<string[]> {
  const chats = await db.execute<{ page_id: string; chat: string }>(sql`
    select m.account_id as page_id, m.conversation_ref as chat from message_archive m
      join unnest(${bigints(marks.map((mark) => mark.pageId))}, ${texts(marks.map((mark) => (table === "media_orders" ? mark.ref : mark.ref2)))}) as w(page_id, ref)
        on m.account_id = w.page_id and m.message_ref = w.ref`);
  return openInChats(db, chats.rows.map((row) => ({ pageId: Number(row.page_id), chat: row.chat })));
}
