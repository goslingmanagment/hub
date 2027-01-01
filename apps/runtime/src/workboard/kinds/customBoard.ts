import { loadTeamFacts } from "@agency_hub_core/db";
import { WB_CUSTOM_BOARD_KEY, type WbCustomBoardDoc, type WbCustomPage } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { customsPassedOf } from "../../services/custom-orders/docs.ts";
import { customPagesOf } from "../../services/custom-orders/leaders.ts";
import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

/** «Сверено N минут назад» counts minutes. */
const LOOK_EVERY_MS = 60_000;

/** The board as it is kept: every page with the logins that lead it, everybody's name. A reader gets their own. */
export interface CustomBoardStored {
  readerAt: string | null;
  nightlyAt: string | null;
  names: Record<string, string>;
  pages: ReturnType<typeof boardPagesOf>;
  agents: Record<string, string>;
}

const board = async () => [WB_CUSTOM_BOARD_KEY];

/** What the board shows besides its orders and findings: one row. */
export const customBoardKind: WbKind<CustomBoardStored, null> = {
  kind: "customBoard",
  lane: "work",
  stage: 3,
  schema: 1,
  inputs: [
    ...["custom_findings", "models", "pages", "people", "person_logins", "person_working_pages", "team_roles", "users"].map((table) => ({ table, keysOf: board })),
    { table: "object_events", keysOf: async (marks) => (marks.some((mark) => mark.ref === "custom_order") ? board() : []) },
    // Every request of a key moves its `expires_at`.
    { table: "agent_keys", coalesceMs: LOOK_EVERY_MS, keysOf: board },
    { view: "wb_v_system_routines", feeds: ["doc.readerAt", "doc.nightlyAt"] },
  ],
  async compute(db, _keys, now) {
    const [facts, passed, logins, active, agents] = await Promise.all([
      loadTeamFacts(db),
      customsPassedOf(db),
      namesOf(db, sql`select id, username as name from users where deleted_at is null`),
      namesOf(db, sql`select id, label as name from pages where status = 'active'`),
      namesOf(db, sql`select id, name from agent_keys where id in (
        select actor_agent_key_id from object_events where object_type = 'custom_order'
        union select resolved_by_agent_key_id from custom_findings)`),
    ]);
    const people = new Map(facts.people.map((person) => [person.personId, person.name]));
    const named = new Map(facts.logins.map((login) => [login.userId, people.get(login.personId)]));
    return [{
      key: WB_CUSTOM_BOARD_KEY,
      pageId: null,
      userId: null,
      day: null,
      doc: {
        ...passed,
        names: Object.fromEntries([...logins].map(([id, username]) => [id, named.get(id) || username])),
        pages: boardPagesOf(facts, active),
        agents: Object.fromEntries(agents),
      },
      ownerDoc: null,
      audience: { all: true },
      dueAt: new Date(now.getTime() + LOOK_EVERY_MS),
    }];
  },
  allKeys: board,
  forViewer({ doc: { names, pages, ...doc } }, viewer): WbCustomBoardDoc {
    const seen = viewer.customsPages === null ? null : viewer.pages;
    return {
      ...doc,
      name: names[viewer.userId] ?? null,
      pages: pages.filter((page) => seen === null || seen.has(page.id)).map(({ checkUserId: _check, shootUserIds: _shoot, ...page }): WbCustomPage => page),
      leads: viewer.customPhases ?? { check: [], shoot: [] },
    };
  },
};

const boardPagesOf = (facts: Parameters<typeof customPagesOf>[0], active: ReadonlyMap<number, string>) =>
  customPagesOf(facts).map((page) => ({ ...page, active: active.has(page.id) }));

async function namesOf(db: WbRead, query: ReturnType<typeof sql>): Promise<Map<number, string>> {
  return new Map((await db.execute<{ id: string | number; name: string }>(query)).rows.map((row) => [Number(row.id), row.name]));
}
