import { listMatterPageLabels, listMatterUsernames, listWbMatters, type WbMatterRow } from "@agency_hub_core/db";
import type { WbAudience, WbMatterDoc } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

/**
 * Open matters («Ждут вас»), one row each. What a matter says — its title, its evidence — is written into it by its one
 * writer, who writes it again when the sale, the report or the order behind it changes: none of those tables is an input. Of
 * the rest only names are added (pages, people), and who leads the pages' models: a team lead's role matter is theirs.
 */
export const matterKind: WbKind<Omit<WbMatterDoc, "evidence"> & { evidence?: WbMatterDoc["evidence"] }, Pick<WbMatterDoc, "evidence"> | null> = {
  kind: "matter",
  lane: "work",
  stage: 5,
  schema: 1,
  inputs: [
    { table: "matters", keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) },
    { table: "pages", keysOf: (marks, db) => openKeys(db, sql`m.page_ids && ${ids(marks.map((mark) => mark.rowId))}`) },
    { table: "users", keysOf: (marks, db) => openKeys(db, sql`m.owner_user_id = any(${ids(marks.map((mark) => mark.userId))}) or ${ofLeads}`) },
    { table: "person_logins", keysOf: (marks, db) => openKeys(db, sql`m.owner_user_id = any(${ids(marks.map((mark) => mark.userId))}) or ${ofLeads}`) },
    {
      table: "people",
      keysOf: (marks, db) => openKeys(db, sql`m.owner_user_id in (
        select l.user_id from person_logins l where l.person_id = any(${ids(marks.map((mark) => mark.rowId))})) or ${ofLeads}`),
    },
    { table: "team_roles", keysOf: (_marks, db) => openKeys(db, ofLeads) },
  ],
  async compute(db, keys) {
    const rows = await listWbMatters(db, keys);
    const [{ labelOf }, names] = [
      await listMatterPageLabels(db),
      await listMatterUsernames(db, rows.flatMap((row) => ("userId" in row.owner ? [row.owner.userId] : []))),
    ];
    return rows.map((row) => {
      const { evidence } = row;
      const login = "userId" in row.owner ? row.owner.userId : null;
      return {
        key: String(row.id),
        pageId: null,
        userId: login,
        day: null,
        doc: {
          kind: row.kind, title: row.title, object: row.object,
          pages: row.pageIds.flatMap((id) => (labelOf.has(id) ? [{ id, label: labelOf.get(id)! }] : [])),
          owner: "userId" in row.owner
            ? { kind: "user", userId: row.owner.userId, username: names.get(row.owner.userId)?.username ?? "", displayName: names.get(row.owner.userId)?.displayName ?? null }
            : { kind: "role", role: row.owner.role },
          unled: row.unled, money: row.money, link: row.link, openedAt: row.openedAt.toISOString(),
          ...(row.money ? {} : { evidence }),
        },
        // Whoever a matter waits for decides by its evidence, so only the one with money keeps it for the owner alone.
        ownerDoc: row.money ? { evidence } : null,
        audience: audienceOf(row),
        dueAt: null,
      };
    });
  },
  allKeys: (db) => openKeys(db, sql`true`),
  forViewer: ({ doc, ownerDoc }): WbMatterDoc => ({ ...doc, evidence: ownerDoc?.evidence ?? doc.evidence ?? {} }),
};

/** The owner reads every matter and is the only one to read one with money; else whoever it waits for, a role's — whoever leads its pages. */
function audienceOf(row: WbMatterRow): WbAudience {
  if (row.money) return { owner: true };
  if ("userId" in row.owner) return { owner: true, logins: [row.owner.userId] };
  return row.leadPersonIds.length > 0 ? { owner: true, persons: row.leadPersonIds } : { owner: true };
}

const ids = (values: readonly (string | number | null)[]) => sql`${sql.param(values.flatMap((value) => (value === null ? [] : [String(value)])))}::bigint[]`;
/** Whose they are changes with who leads and who has signed in: a few at any time. */
const ofLeads = sql`m.owner_role = 'team_lead'`;

async function openKeys(db: WbRead, where: SQL): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`select m.id::text as key from matters m where m.state = 'open' and (${where})`);
  return result.rows.map((row) => row.key);
}
