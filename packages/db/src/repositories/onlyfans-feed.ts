import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

/**
 * The OnlyFans feed from the chat extension on OnlyMonster ChatSpace (0341;
 * apps/runtime services/client-onlyfans-feed.ts): the stores only it reads and
 * writes. Money itself goes through the transactions repository; here are the
 * sightings that claim a row, the platform's own lifetime sums of a fan, and
 * the chat list's unread count.
 */

export type OnlyfansFeedMoneySighting = "ws" | "ledger";

/** A transactions row a sighting may claim as the same purchase. */
export interface OnlyfansFeedMoneyCandidate {
  id: number;
  transactionId: string;
  source: string;
  canonicalType: string;
  grossAmountMills: bigint;
  occurredAt: Date;
  /** A sighting of the socket already claims it. */
  claimedByWs: boolean;
  /** A sighting of the ledger already claims it. */
  claimedByLedger: boolean;
}

/** The row a sighting key already claims, or null: a sighting is applied once. */
export async function findOnlyfansFeedMoneyClaim(
  db: Database,
  input: { pageId: number; feedKey: string },
): Promise<{ transactionRowId: number } | null> {
  const result = await db.execute<{ transaction_row_id: string }>(sql`
    select transaction_row_id::text
    from onlyfans_feed_money_claims
    where platform_account_id = ${input.pageId} and feed_key = ${input.feedKey}
  `);
  const row = result.rows[0];
  return row ? { transactionRowId: Number(row.transaction_row_id) } : null;
}

/**
 * The page's active positive rows of one fan, of exactly this gross amount,
 * inside [from, to]: what a sighting may claim. The fan is named by the hub's
 * fan row or by OnlyFans' id as a writer stored it.
 */
export async function listOnlyfansFeedMoneyCandidates(
  db: Database,
  input: { pageId: number; fanId: number | null; fanRef: string; grossAmountMills: bigint; from: Date; to: Date },
): Promise<OnlyfansFeedMoneyCandidate[]> {
  const result = await db.execute<{
    id: string;
    transaction_id: string;
    source: string;
    canonical_type: string;
    gross_amount_mills: string;
    occurred_at: Date | string;
    claimed_by_ws: boolean;
    claimed_by_ledger: boolean;
  }>(sql`
    select t.id::text, t.transaction_id, t.source, t.canonical_type::text,
           t.gross_amount_mills::text, t.occurred_at,
           exists (select 1 from onlyfans_feed_money_claims c
                   where c.transaction_row_id = t.id and c.sighting = 'ws') as claimed_by_ws,
           exists (select 1 from onlyfans_feed_money_claims c
                   where c.transaction_row_id = t.id and c.sighting = 'ledger') as claimed_by_ledger
    from transactions t
    where t.platform_account_id = ${input.pageId}
      and t.is_active
      and t.gross_amount_mills = ${input.grossAmountMills}
      and t.occurred_at between ${input.from} and ${input.to}
      and (${input.fanId === null ? sql`false` : sql`t.fan_id = ${input.fanId}`}
        or t.correlation_account_id = ${input.fanRef}
        or t.sender_id = ${input.fanRef})
    order by t.occurred_at, t.id
    limit 50
  `);
  return result.rows.map((row) => ({
    id: Number(row.id),
    transactionId: row.transaction_id,
    source: row.source,
    canonicalType: row.canonical_type,
    grossAmountMills: BigInt(row.gross_amount_mills),
    occurredAt: new Date(row.occurred_at),
    claimedByWs: row.claimed_by_ws,
    claimedByLedger: row.claimed_by_ledger,
  }));
}

/** The page's row with this transaction id, or null. */
export async function findOnlyfansFeedTransactionRow(
  db: Database,
  input: { pageId: number; transactionId: string },
): Promise<{ id: number; source: string; transactionId: string; isActive: boolean } | null> {
  const result = await db.execute<{ id: string; source: string; transaction_id: string; is_active: boolean }>(sql`
    select id::text, source, transaction_id, is_active
    from transactions
    where platform_account_id = ${input.pageId} and transaction_id = ${input.transactionId}
  `);
  const row = result.rows[0];
  return row ? { id: Number(row.id), source: row.source, transactionId: row.transaction_id, isActive: row.is_active } : null;
}

/** A sighting claims a row: false when the key or the row's slot for its kind is taken already. */
export async function insertOnlyfansFeedMoneyClaim(
  db: Database,
  input: { pageId: number; feedKey: string; sighting: OnlyfansFeedMoneySighting; transactionRowId: number; observationId: number | null },
): Promise<boolean> {
  const result = await db.execute(sql`
    insert into onlyfans_feed_money_claims (platform_account_id, feed_key, sighting, transaction_row_id, observation_id)
    values (${input.pageId}, ${input.feedKey}, ${input.sighting}, ${input.transactionRowId}, ${input.observationId})
    on conflict do nothing
    returning feed_key
  `);
  return result.rows.length > 0;
}

/**
 * OnlyFans' ledger settled the purchase a ledger sighting claims — its `done`,
 * or `undo` (charged back) — recorded on the feed's OWN claim, once: the first
 * such reading stays. The claimed row is never changed (a row of another writer
 * is not the feed's to change): readers count a pending row with a settled
 * claim as posted (settledTransactionStateSql). Null when there is no unsettled
 * ledger claim under this key; else the row's time and whether the state the
 * readers count changed (the row is active and pending).
 */
export async function settleOnlyfansFeedMoneyClaim(
  db: Database,
  input: { pageId: number; feedKey: string; observationId: number },
): Promise<{ occurredAt: Date; countedAsPosted: boolean } | null> {
  const result = await db.execute<{ occurred_at: Date | string; counted_as_posted: boolean }>(sql`
    update onlyfans_feed_money_claims c set
      settled_observation_id = ${input.observationId},
      settled_at = now()
    from transactions t
    where c.platform_account_id = ${input.pageId} and c.feed_key = ${input.feedKey}
      and c.sighting = 'ledger' and c.settled_at is null
      and t.id = c.transaction_row_id
    returning t.occurred_at, (t.is_active and t.transaction_state = 'pending') as counted_as_posted
  `);
  const row = result.rows[0];
  return row ? { occurredAt: new Date(row.occurred_at), countedAsPosted: row.counted_as_posted } : null;
}

/**
 * The page's active pending rows no ledger reading settled yet, each with the
 * OnlyFans id its ledger record carries: the claim's (`ledger:<id>`) when a
 * ledger sighting claims it, else the row's own id (OnlyFans' own, as OFAPI
 * wrote it). What a journaled `done` may still settle.
 */
export async function listOnlyfansFeedUnsettledPendings(
  db: Database,
  pageId: number,
): Promise<Array<{ rowId: number; occurredAt: Date; ledgerRef: string }>> {
  const result = await db.execute<{ id: string; occurred_at: Date | string; ledger_ref: string }>(sql`
    select t.id::text, t.occurred_at,
           case when c.feed_key like 'ledger:%' then substr(c.feed_key, 8) else t.transaction_id end as ledger_ref
    from transactions t
    left join onlyfans_feed_money_claims c on c.transaction_row_id = t.id and c.sighting = 'ledger'
    where t.platform_account_id = ${pageId}
      and t.is_active
      and t.transaction_state = 'pending'
      and c.settled_at is null
    order by t.occurred_at, t.id
  `);
  return result.rows.map((row) => ({ rowId: Number(row.id), occurredAt: new Date(row.occurred_at), ledgerRef: row.ledger_ref }));
}

/** The page's journaled ledger records of these OnlyFans ids that settle a purchase (`done`, `undo`), since a time, oldest first. */
export async function listOnlyfansFeedLedgerSettlementObservations(
  db: Database,
  input: { pageId: number; ledgerRefs: readonly string[]; since: Date },
): Promise<Array<{ id: number; receivedAt: Date; payload: unknown }>> {
  if (input.ledgerRefs.length === 0) return [];
  const result = await db.execute<{ id: string; received_at: Date | string; payload: unknown }>(sql`
    select id::text, received_at, payload
    from observations
    where source = 'client_capture'
      and kind = 'client.onlyfans_feed.v1'
      and account_id = ${input.pageId}
      and received_at >= ${input.since}
      and payload -> 'record' ->> 'kind' = 'ledger'
      and payload -> 'record' ->> 'status' in ('done', 'undo')
      and payload -> 'record' ->> 'transactionRef' = any(${sql.param([...input.ledgerRefs])}::text[])
    order by received_at, id
  `);
  return result.rows.map((row) => ({ id: Number(row.id), receivedAt: new Date(row.received_at), payload: row.payload }));
}

/**
 * The ledger's own figures replace the socket's estimate on the row the socket
 * wrote for the same purchase: its net and its status. Only a `chatspace:ws`
 * row is ever touched here. A reversal of that sale already written (OFAPI may
 * have counted it against the estimate) and its event follow in the same
 * statement, so the pair still nets to zero (0454). The sale's time and the
 * earliest reversal time it moved, for the caller's rollups.
 */
export async function refineOnlyfansFeedWsTransaction(
  db: Database,
  input: { rowId: number; creatorNetAmountMills: bigint; rawStatus: string; sourceObservationId: number | null },
): Promise<{ saleAt: Date | null; reversalFrom: Date | null }> {
  const result = await db.execute<{ sale_at: Date | string | null; reversal_from: Date | string | null }>(sql`
    with ws as (
      update transactions set
        creator_net_amount_mills = ${input.creatorNetAmountMills},
        raw_status = ${input.rawStatus},
        source_updated_at = now(),
        source_observation_id = coalesce(source_observation_id, ${input.sourceObservationId})
      where id = ${input.rowId} and source = 'chatspace:ws'
      returning id, platform_account_id, transaction_id, occurred_at
    ), reversal as (
      update transactions r set creator_net_amount_mills = ${-input.creatorNetAmountMills}, source_updated_at = now()
      from ws
      where r.platform_account_id = ws.platform_account_id
        and r.transaction_id in (ws.transaction_id || ':reversal', ws.transaction_id || ':chargeback')
        and r.is_active
        and r.creator_net_amount_mills is distinct from ${-input.creatorNetAmountMills}
      returning r.occurred_at
    ), event as (
      update payment_reversals e set net_mills = ${input.creatorNetAmountMills}, updated_at = now()
      from ws
      where e.platform_account_id = ws.platform_account_id and e.original_transaction_row_id = ws.id
        and e.state not in ('merged', 'voided') and e.net_mills is distinct from ${input.creatorNetAmountMills}
      returning e.id
    )
    select (select occurred_at from ws) as sale_at, (select min(occurred_at) from reversal) as reversal_from,
      (select count(*) from event) as events
  `);
  const row = result.rows[0];
  const at = (value: Date | string | null | undefined) => (value === null || value === undefined ? null : new Date(value));
  return { saleAt: at(row?.sale_at), reversalFrom: at(row?.reversal_from) };
}

/** The fan's lifetime sums by type as OnlyFans counts them; an older reading never replaces a newer one. */
export async function setPageFanPlatformSpend(
  db: Database,
  input: { fanId: number; pageId: number; spend: Record<string, number | null>; observedAt: Date },
): Promise<void> {
  await db.execute(sql`
    update page_fans set
      platform_spend = ${JSON.stringify(input.spend)}::jsonb,
      platform_spend_observed_at = ${input.observedAt}
    where fan_id = ${input.fanId} and platform_account_id = ${input.pageId}
      and (platform_spend_observed_at is null or platform_spend_observed_at <= ${input.observedAt})
  `);
}

/**
 * The chat list's unread count of a chat, as OnlyFans counts it, on the chat
 * the hub holds: it wins over the count the live messages kept (as the REST
 * chat-list reconcile's does). A chat the hub does not hold yet is left alone:
 * its last message makes it.
 */
export async function setPageDmConversationUnreadCount(
  db: Database,
  input: { pageId: number; fanRef: string; unreadCount: number },
): Promise<boolean> {
  const result = await db.execute(sql`
    update page_dm_threads set
      unread_count = ${input.unreadCount},
      last_unread_message_id = case when ${input.unreadCount} = 0 then null else last_unread_message_id end,
      updated_at = now()
    where platform_account_id = ${input.pageId}
      and platform_conversation_id = ${input.fanRef}
      and unread_count is distinct from ${input.unreadCount}
    returning id
  `);
  return result.rows.length > 0;
}

/**
 * The page's transactions writer becomes `chatspace` (the OnlyFans feed's
 * cutoff): the writer before it, or null when the page is not an OnlyFans page.
 */
export async function setOnlyfansFeedTransactionsWriter(
  db: Database,
  pageId: number,
): Promise<{ previousWriter: string | null } | null> {
  const result = await db.execute<{ previous_writer: string | null }>(sql`
    update pages p set transactions_writer = 'chatspace'
    from (select id, transactions_writer from pages where id = ${pageId} for update) before
    where p.id = before.id and p.platform = 'onlyfans'
    returning before.transactions_writer as previous_writer
  `);
  const row = result.rows[0];
  return row ? { previousWriter: row.previous_writer } : null;
}

/** The feed's money records of a page journaled since a time, oldest first, a page at a time. */
export async function listOnlyfansFeedMoneyObservations(
  db: Database,
  input: { pageId: number; since: Date; after: { receivedAt: Date; id: number } | null; limit: number },
): Promise<Array<{ id: number; receivedAt: Date; payload: unknown }>> {
  const result = await db.execute<{ id: string; received_at: Date | string; payload: unknown }>(sql`
    select id::text, received_at, payload
    from observations
    where source = 'client_capture'
      and kind = 'client.onlyfans_feed.v1'
      and account_id = ${input.pageId}
      and received_at >= ${input.since}
      and payload -> 'record' ->> 'kind' in ('ppv', 'tip', 'ledger')
      ${input.after === null ? sql`` : sql`and (received_at, id) > (${input.after.receivedAt}, ${input.after.id})`}
    order by received_at, id
    limit ${input.limit}
  `);
  return result.rows.map((row) => ({ id: Number(row.id), receivedAt: new Date(row.received_at), payload: row.payload }));
}

export interface OnlyfansFeedPollLease {
  granted: boolean;
  holder: "server" | "tab" | null;
  nextAt: Date;
  cursors: { subscribers: string | null; ledger: string | null };
  /** This grant is the ledger's deep pass (0454): read from the newest, the ledger's cursor withheld. */
  deep: boolean;
}

/**
 * The page's poll, asked for by `userId` at `now` (0342): the agency's always-on tab (`server`) while it asked within
 * `serverHoldMs`, else the first that asks once `nextAt` passed; granted — the next one comes `everyMs` later. One
 * row a page, locked for the decision.
 *
 * `awaitedSince`: a handed-in shift report waits for this page's statement since then (the board «Отчёт» asked the
 * read at once). The poll is lent to whoever asks, out of turn, if nobody was lent it since — one read a hand-in;
 * before, the always-on tab kept it and the person watched «Ждём выписку» for up to ten minutes (19.11). Never while
 * a pass lent before the hand-in is still reading (granted within `IN_FLIGHT_MS`, not reported yet): its report comes
 * after the hand-in and covers it, and two tabs never read ChatSpace at once. The out-of-turn grant is stamped no
 * earlier than the hand-in, so a hand-in that landed between the ask's clock and this decision is not lent twice.
 */
/** A pass lent this recently and not reported yet is still reading (a pass takes seconds: two lists, a page or a few). */
const IN_FLIGHT_MS = 2 * 60_000;

export async function takeOnlyfansFeedPoll(
  db: Database,
  input: {
    pageId: number; userId: number; server: boolean; now: Date; everyMs: number; serverHoldMs: number; awaitedSince?: Date | null;
    /**
     * The ledger's deep pass (0454): a grant this long after the last deep one reads the ledger from its newest row
     * again (the cursor withheld, the subscribers' kept), so a sale charged back after the cursor passed it is seen.
     * Never a hand-in's out-of-turn read (it must be quick). Absent: never.
     */
    deepEveryMs?: number | null;
  },
): Promise<OnlyfansFeedPollLease> {
  await db.execute(sql`
    insert into onlyfans_feed_poll_leases (platform_account_id, next_at) values (${input.pageId}, ${input.now})
    on conflict (platform_account_id) do nothing
  `);
  const [row] = (await db.execute<{
    user_id: string | null; server: boolean; next_at: Date | string; server_seen_at: Date | string | null;
    granted_at: Date | string | null; ledger_passed_at: Date | string | null; failed_at: Date | string | null;
    subscribers_cursor: string | null; ledger_cursor: string | null; deep_ledger_granted_at: Date | string | null;
  }>(sql`
    select user_id::text, server, next_at, server_seen_at, granted_at, ledger_passed_at, failed_at, subscribers_cursor, ledger_cursor,
      deep_ledger_granted_at
    from onlyfans_feed_poll_leases where platform_account_id = ${input.pageId} for update
  `)).rows;
  const nextAt = new Date(row!.next_at);
  const serverSeen = row!.server_seen_at === null ? null : new Date(row!.server_seen_at);
  const serverPresent = serverSeen !== null && input.now.getTime() - serverSeen.getTime() <= input.serverHoldMs;
  const due = input.now.getTime() >= nextAt.getTime();
  const at = (value: Date | string | null) => (value === null ? null : new Date(value).getTime());
  const grantedAt = at(row!.granted_at);
  const reportedAt = Math.max(at(row!.ledger_passed_at) ?? 0, at(row!.failed_at) ?? 0);
  const inFlight = grantedAt !== null && reportedAt < grantedAt && input.now.getTime() - grantedAt < IN_FLIGHT_MS;
  const awaited = input.awaitedSince?.getTime() ?? null;
  const outOfTurn = awaited !== null && !inFlight && (grantedAt === null || grantedAt < awaited);
  const granted = (due && (input.server || !serverPresent)) || outOfTurn;
  const grantAt = outOfTurn && awaited !== null && awaited > input.now.getTime() ? new Date(awaited) : input.now;
  const cursors = { subscribers: row!.subscribers_cursor, ledger: row!.ledger_cursor };
  if (!granted) {
    if (input.server) {
      await db.execute(sql`update onlyfans_feed_poll_leases set server_seen_at = ${input.now}, updated_at = now() where platform_account_id = ${input.pageId}`);
    }
    return { granted: false, holder: row!.user_id === null ? null : row!.server ? "server" : "tab", nextAt, cursors, deep: false };
  }
  const lastDeep = at(row!.deep_ledger_granted_at);
  const deep = input.deepEveryMs !== undefined && input.deepEveryMs !== null && awaited === null
    && (lastDeep === null || input.now.getTime() - lastDeep >= input.deepEveryMs);
  const next = new Date(input.now.getTime() + input.everyMs);
  await db.execute(sql`
    update onlyfans_feed_poll_leases set
      user_id = ${input.userId}, server = ${input.server}, granted_at = ${grantAt}, next_at = ${next},
      server_seen_at = case when ${input.server} then ${input.now} else server_seen_at end,
      deep_ledger_granted_at = case when ${deep} then ${grantAt} else deep_ledger_granted_at end,
      updated_at = now()
    where platform_account_id = ${input.pageId}
  `);
  return {
    granted: true,
    holder: input.server ? "server" : "tab",
    nextAt: next,
    // The deep pass reads the ledger from its newest row; the subscribers' cursor stays (one page of them).
    cursors: deep ? { subscribers: cursors.subscribers, ledger: null } : cursors,
    deep,
  };
}

/**
 * The holder of the page's deep grant read the ledger through (0454): `deep_ledger_passed_at` moves, and — when the
 * holder said how deep it read (stage 2, `floorAt`) — `deep_ledger_floor_at` is that depth; without it the floor stays
 * as it was. Taken only from the holder of the deep grant, within `holdMs` of it; false — not that grant's report.
 */
export async function recordOnlyfansFeedDeepPass(
  db: Database,
  input: { pageId: number; userId: number; now: Date; holdMs: number; floorAt?: Date | null },
): Promise<boolean> {
  const floor = input.floorAt === undefined || input.floorAt === null ? sql`` : sql`, deep_ledger_floor_at = ${input.floorAt}`;
  const result = await db.execute(sql`
    update onlyfans_feed_poll_leases set deep_ledger_passed_at = ${input.now}${floor}, updated_at = now()
    where platform_account_id = ${input.pageId}
      and user_id = ${input.userId}
      and granted_at is not null and granted_at = deep_ledger_granted_at
      and granted_at >= ${new Date(input.now.getTime() - input.holdMs)}
    returning platform_account_id
  `);
  return result.rows.length > 0;
}

/** The newest item of a list the feed brought moves forward, by the item's own time; an older one changes nothing. */
export async function advanceOnlyfansFeedPollCursor(
  db: Database,
  input: { pageId: number; list: "subscribers" | "ledger"; ref: string; at: Date },
): Promise<void> {
  const column = input.list === "subscribers" ? sql.raw("subscribers_cursor") : sql.raw("ledger_cursor");
  const columnAt = input.list === "subscribers" ? sql.raw("subscribers_cursor_at") : sql.raw("ledger_cursor_at");
  await db.execute(sql`
    insert into onlyfans_feed_poll_leases (platform_account_id, ${column}, ${columnAt}) values (${input.pageId}, ${input.ref}, ${input.at})
    on conflict (platform_account_id) do update set ${column} = excluded.${column}, ${columnAt} = excluded.${columnAt}, updated_at = now()
    where onlyfans_feed_poll_leases.${columnAt} is null or onlyfans_feed_poll_leases.${columnAt} < excluded.${columnAt}
  `);
}

/**
 * How the holder's pass of the page's poll went (0344): a list read back to the cursor stamps its time; a pass that
 * failed stamps `failed_at`. Taken only from the tab that holds the poll, within `holdMs` of its grant: false — not
 * the holder's, nothing changes.
 */
export async function recordOnlyfansFeedPollPass(
  db: Database,
  input: { pageId: number; userId: number; now: Date; holdMs: number; passed: { subscribers: boolean; ledger: boolean } },
): Promise<boolean> {
  const failed = !input.passed.subscribers || !input.passed.ledger;
  const result = await db.execute(sql`
    update onlyfans_feed_poll_leases set
      subscribers_passed_at = case when ${input.passed.subscribers} then ${input.now} else subscribers_passed_at end,
      ledger_passed_at = case when ${input.passed.ledger} then ${input.now} else ledger_passed_at end,
      failed_at = case when ${failed} then ${input.now} else failed_at end,
      updated_at = now()
    where platform_account_id = ${input.pageId}
      and user_id = ${input.userId}
      and granted_at >= ${new Date(input.now.getTime() - input.holdMs)}
    returning platform_account_id
  `);
  return result.rows.length > 0;
}

/** What «Новые» read of the page's poll: when its notifications were last read whole, and when a pass last failed. */
export async function readOnlyfansFeedPollPasses(
  db: Database,
  pageId: number,
): Promise<{ subscribersPassedAt: Date | null; failedAt: Date | null } | null> {
  const [row] = (await db.execute<{ subscribers_passed_at: Date | string | null; failed_at: Date | string | null }>(sql`
    select subscribers_passed_at, failed_at from onlyfans_feed_poll_leases where platform_account_id = ${pageId}
  `)).rows;
  if (row === undefined) return null;
  const at = (value: Date | string | null) => (value === null ? null : new Date(value));
  return { subscribersPassedAt: at(row.subscribers_passed_at), failedAt: at(row.failed_at) };
}

/**
 * The page's new subscribers the feed journaled since a time that are not events yet (the canonicalizer's queue).
 * One bounded probe per version below the floor off observations_health_floor_idx, the way its webhook sibling
 * (`countClientAudiencePendingNotifications`) reads: a caught-up page is an empty index range, never a walk of the
 * page's journal. A parse version is never negative (`insertObservation` refuses one).
 */
export async function countOnlyfansFeedPendingSubscribers(
  db: Database,
  input: { pageId: number; since: Date; belowParseVersion: number },
): Promise<number> {
  if (input.belowParseVersion <= 0) return 0;
  const result = await db.execute<{ n: number }>(sql`
    select count(*)::int as n
    from generate_series(0, ${input.belowParseVersion - 1}::integer) as below_floor(parse_version)
    cross join lateral (
      select 1 from observations o
      where o.parse_version = below_floor.parse_version and o.source = 'client_capture' and o.kind = 'client.onlyfans_feed.v1'
        and o.account_id = ${input.pageId} and o.received_at >= ${input.since}
        and o.payload -> 'record' ->> 'kind' = 'subscriber'
    ) pending
  `);
  return Number(result.rows[0]?.n ?? 0);
}

/** The page's poll as it stands, lending nothing (a holder's report is answered with it). */
export async function readOnlyfansFeedPoll(db: Database, pageId: number, now: Date): Promise<OnlyfansFeedPollLease> {
  const [row] = (await db.execute<{
    user_id: string | null; server: boolean; next_at: Date | string; subscribers_cursor: string | null; ledger_cursor: string | null;
  }>(sql`
    select user_id::text, server, next_at, subscribers_cursor, ledger_cursor from onlyfans_feed_poll_leases where platform_account_id = ${pageId}
  `)).rows;
  if (row === undefined) return { granted: false, holder: null, nextAt: now, cursors: { subscribers: null, ledger: null }, deep: false };
  return {
    granted: false,
    holder: row.user_id === null ? null : row.server ? "server" : "tab",
    nextAt: new Date(row.next_at),
    cursors: { subscribers: row.subscribers_cursor, ledger: row.ledger_cursor },
    deep: false,
  };
}
