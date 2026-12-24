import { listLoginPeople, readSaleRuleSwitch, SALE_RULE_SINCE_DAY, STANDING_SALE, type WbMark } from "@agency_hub_core/db";
import { moscowDayOfMs, moscowDayStartMs, WB_MONEY_RULE_KEY, type WbDayPageDoc, type WbDaySum, type WbMoneyRule } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { WbComputed, WbKind } from "../kind.ts";
import { bigints, keysIn, texts } from "../keys.ts";
import type { WbRead } from "../read.ts";
import { SINCE_RULE } from "../sale-keys.ts";

const DAY_MS = 86_400_000;

/** A login with the pages it ever worked on: whoever reads one of them has it. */
type RuleLogin = WbMoneyRule["logins"][number] & { pages: number[] };
type StoredRule = Omit<WbMoneyRule, "logins"> & { logins: RuleLogin[] };

/**
 * The money of the shifts, as far as no sale and no shift says it. A page's day: what its sales add up to, counted from
 * the transactions and not from the rows of the sales, so that one missing there shows (`WbAuditor.minute`). And one row
 * of what the money is counted by: since when by the rule of whose a sale is, whose each login is and since when Hub knows
 * its work. Of the minutes that row knows the first of each login and page alone.
 */
export const dayPageKind: WbKind<WbDaySum | StoredRule, null> = {
  kind: "dayPage",
  lane: "work",
  stage: 4,
  schema: 2,
  since: SALE_RULE_SINCE_DAY,
  inputs: [
    {
      table: "transactions",
      keysOf: async (marks) => marks.flatMap(({ pageId, at }) => (pageId === null || at === null ? [] : [`${moscowDayOfMs(at.getTime())}:${pageId}`])),
    },
    // A page is where the first minutes are looked for.
    ...["sale_rule_switch", "people", "person_logins", "users", "pages"].map((table) => ({ table, keysOf: async () => [WB_MONEY_RULE_KEY] })),
    { table: "chatter_activity_minutes", coalesceMs: 20_000, keysOf: ofFirstMinutes },
  ],
  async compute(db, keys) {
    const days = await daySums(db, keys.filter((key) => key !== WB_MONEY_RULE_KEY));
    return keys.includes(WB_MONEY_RULE_KEY) ? [...days, await moneyRule(db)] : days;
  },
  allKeys: async (db) => [WB_MONEY_RULE_KEY, ...await keysIn(db, sql`
    select distinct to_char(t.occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') || ':' || t.platform_account_id as key
      from transactions t where ${STANDING_SALE} and ${SINCE_RULE}`)],
  forViewer({ doc }, viewer): WbDayPageDoc {
    if (doc.is === "day") return doc;
    const seen = new Set(doc.logins.flatMap(({ userId, pages }) =>
      (viewer.pages === null || viewer.ownLogins.has(userId) || pages.some((page) => viewer.pages!.has(page)) ? [userId] : [])));
    // A share is its person's under any login of theirs.
    const people = new Set(doc.logins.flatMap(({ userId, personId }) => (personId !== null && seen.has(userId) ? [personId] : [])));
    return {
      ...doc,
      logins: doc.logins.filter(({ userId, personId }) => seen.has(userId) || (personId !== null && people.has(personId)))
        .map(({ pages: _pages, ...login }) => login),
    };
  },
};

async function daySums(db: WbRead, keys: readonly string[]): Promise<WbComputed<WbDaySum, null>[]> {
  const asked = keys.map((key) => ({ key, day: key.slice(0, 10), pageId: Number(key.slice(11)) })).filter(({ day }) => day >= SALE_RULE_SINCE_DAY);
  if (asked.length === 0) return [];
  const starts = asked.map(({ day }) => moscowDayStartMs(day));
  const result = await db.execute<{ key: string; sales: number; net: string }>(sql`
    select k.key, count(*)::int as sales, sum(t.creator_net_amount_mills)::text as net
      from unnest(${texts(asked.map((one) => one.key))}, ${bigints(asked.map((one) => one.pageId))},
                  ${times(starts)}, ${times(starts.map((start) => start + DAY_MS))}) as k(key, page_id, starts, ends)
      join transactions t on t.platform_account_id = k.page_id and t.occurred_at >= k.starts and t.occurred_at < k.ends and ${STANDING_SALE}
     group by k.key`);
  const sums = new Map(result.rows.map((row) => [row.key, row]));
  return asked.flatMap(({ key, day, pageId }) => {
    const sum = sums.get(key);
    return sum === undefined ? [] : [{
      key, pageId, userId: null, day, doc: { is: "day" as const, sales: sum.sales, netMills: Number(sum.net) }, ownerDoc: null, audience: { owner: true as const }, dueAt: null,
    }];
  });
}

async function moneyRule(db: WbRead): Promise<WbComputed<StoredRule, null>> {
  const rule = await readSaleRuleSwitch(db);
  const people = await listLoginPeople(db);
  // One probe of the primary key a login and page, as `listFirstChatterActivities`.
  const result = await db.execute<{ user_id: string; page_id: string; first: Date | string }>(sql`
    select u.id::text as user_id, p.id::text as page_id, f.minute as first
      from users u cross join pages p
      cross join lateral (select m.minute from chatter_activity_minutes m where m.user_id = u.id and m.page_id = p.id order by m.minute limit 1) f`);
  const worked = new Map<number, { pages: number[]; first: number }>();
  for (const row of result.rows) {
    const known = worked.get(Number(row.user_id));
    const first = new Date(row.first).getTime();
    worked.set(Number(row.user_id), { pages: [...known?.pages ?? [], Number(row.page_id)].sort((a, b) => a - b), first: Math.min(first, known?.first ?? first) });
  }
  const firsts = [...worked.values()].map((one) => one.first);
  return {
    key: WB_MONEY_RULE_KEY, pageId: null, userId: null, day: null,
    doc: {
      is: "rule",
      ruleFrom: rule.screensFrom,
      knownSince: firsts.length === 0 ? null : iso(Math.min(...firsts)),
      logins: people.map(({ userId, username, personId, personCode, displayName }): RuleLogin => {
        const one = worked.get(userId);
        return { userId, username, personId, personCode, displayName, firstAt: one === undefined ? null : iso(one.first), pages: one?.pages ?? [] };
      }),
    },
    ownerDoc: null, audience: { all: true }, dueAt: null,
  };
}

/** A minute after the first one of its login on its page changes nothing, and they all are but one. */
async function ofFirstMinutes(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const stored = await db.execute<{ doc: StoredRule }>(sql`select doc from wb_rows where kind = 'dayPage' and key = ${WB_MONEY_RULE_KEY} and not deleted`);
  const known = new Map(stored.rows[0]?.doc.logins.map((login) => [login.userId, login]));
  const first = marks.some(({ op, userId, pageId, at }) => {
    const login = known.get(userId!);
    return op === "D" || login?.firstAt == null || at!.getTime() <= Date.parse(login.firstAt) || !login.pages.includes(pageId!);
  });
  return first ? [WB_MONEY_RULE_KEY] : [];
}

const iso = (ms: number) => new Date(ms).toISOString();
const times = (moments: readonly number[]) => sql`${sql.param(moments.map(iso))}::timestamptz[]`;
