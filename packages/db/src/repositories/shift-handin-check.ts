import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { markShiftBookDirtyDaysOfHandin } from "./shift-book.ts";
import { modelCommentsOf } from "./shift-handins.ts";

// The «Отчёт» board's check after a hand-in and «нет в Hub» (products plan 2026-11-13, package R §5): what the sync
// machinery and ChatSpace's feed already record, read — never a request of their own — and the sightings' matching,
// the 48-hour line, the pot's offers and the «после сдачи» mark. Raw SQL: the tables are the migrations' alone.

type Row = Record<string, unknown>;

const num = (value: unknown) => Number(value);
const date = (value: unknown) => (value instanceof Date ? value : new Date(String(value)));
const ids = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;

/**
 * The wallet's window read of a Fansly page the engine runs (`transactions.rescan`: from the checkpoint minus 7 days, a
 * certified round proves it read every row of its window — `proof.walkStartedAt`). The head walk stops at the first
 * known row: it proves no coverage. A page the engine does not run has none.
 */
export interface WalletRescanRow {
  pageId: number;
  state: string;
  dueAt: Date;
  /** When the last certified round's walk began; null — none certified. */
  walkStartedAt: Date | null;
}

export async function listWalletRescans(db: Database, pageIds: readonly number[]): Promise<Map<number, WalletRescanRow>> {
  if (pageIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select page_id, state, due_at, proof ->> 'walkStartedAt' as walk_started_at from sync_work
    where page_id = any(${ids(pageIds)}) and resource = 'transactions.rescan' and not shadow and state in ('open', 'running')`);
  return new Map(result.rows.map((row) => {
    const walk = row.walk_started_at === null || row.walk_started_at === undefined ? null : new Date(String(row.walk_started_at));
    return [num(row.page_id), {
      pageId: num(row.page_id), state: String(row.state), dueAt: date(row.due_at),
      walkStartedAt: walk === null || Number.isNaN(walk.getTime()) ? null : walk,
    }];
  }));
}

/** What Hub holds now of each transaction: its net, its state, and whether ChatSpace's statement confirmed it (OnlyFans). */
export async function listTransactionChecks(db: Database, transactionIds: readonly number[]): Promise<Map<number, { netMills: number; state: string; statementSeen: boolean }>> {
  if (transactionIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select t.id, t.creator_net_amount_mills, t.transaction_state::text as state,
      (t.source <> 'chatspace:ws' or exists (select 1 from onlyfans_feed_money_claims c where c.transaction_row_id = t.id and c.sighting = 'ledger')) as statement_seen
    from transactions t where t.id = any(${ids(transactionIds)})`);
  return new Map(result.rows.map((row) => [num(row.id), { netMills: num(row.creator_net_amount_mills), state: String(row.state), statementSeen: Boolean(row.statement_seen) }]));
}

/**
 * Whether a version counts money — a line, a «мимо площадки» amount, or a total — the ONE predicate of «this report
 * counts», in TS here and in SQL (`versionCountsMoneySql`, a version aliased `v`): a report that holds only an owner's
 * confirmed «мимо площадки» counts as much as one with sales (a merge or a cancel must leave it at nothing).
 */
export function versionCountsMoney(version: { lines: readonly unknown[]; offPlatform: readonly unknown[]; totalMills: number }): boolean {
  return version.lines.length > 0 || version.offPlatform.length > 0 || version.totalMills !== 0;
}
const versionCountsMoneySql = sql`(jsonb_array_length(v.lines) > 0 or jsonb_array_length(v.off_platform) > 0 or v.total_mills <> 0)`;

/** The phases of a hand-in still in its check, waiting for «Подтверждаю», or in «Правка»: a gone shift's pass settles them. */
const GONE_SETTLED_PHASES = ["checking", "confirm", "fixing"] as const;
const goneSettledPhasesSql = sql.raw(GONE_SETTLED_PHASES.map((phase) => `'${phase}'`).join(", "));

/** The stored bounds of work the person has handed in, in milliseconds. They identify a stretch, never its duration. */
export interface ReportedShiftWindow {
  startedAt: number;
  endedAt: number;
}

/**
 * Handing in a short shift keeps it through checking, confirmation and counting, even with no sales. A draft alone
 * says nothing. A dropped row may come back for an outstanding counted report, never a cancelled one or a merge.
 * The caller has already selected the logins of the realm whose minutes it read.
 */
export async function listReportedShiftWindows(
  db: Database,
  input: { userIds: readonly number[]; from: Date; to: Date },
): Promise<Map<number, ReportedShiftWindow[]>> {
  const windows = new Map<number, ReportedShiftWindow[]>();
  if (input.userIds.length === 0) return windows;
  const result = await db.execute<Row>(sql`
    select s.user_id, s.started_at, s.ended_at
    from shifts s join shift_handins h on h.shift_id = s.id and h.user_id = s.user_id
    where s.user_id = any(${ids(input.userIds)})
      and s.started_at < ${input.to.toISOString()}::timestamptz and s.ended_at > ${input.from.toISOString()}::timestamptz
      and (
        (s.state in ('going', 'closed') and (h.current_version is not null or h.phase in (${goneSettledPhasesSql})))
        or (s.state = 'dropped' and h.gone_kept_version is distinct from h.current_version
          and exists (select 1 from shift_handin_versions v where v.handin_id = h.id and v.version = h.current_version and ${versionCountsMoneySql}))
      )`);
  for (const row of result.rows) {
    const userId = num(row.user_id);
    const list = windows.get(userId) ?? [];
    list.push({ startedAt: date(row.started_at).getTime(), endedAt: date(row.ended_at).getTime() });
    windows.set(userId, list);
  }
  return windows;
}

/**
 * Whether the minute pass still settles a gone shift's report — the TS twin of `listHandinsOfGoneShifts`' selection: a
 * hand-in in its check, to confirm or in «Правка», or a newest version that counts money and is not kept in force. False
 * — the pass never touches it again (a merge never moves it). `latest` — the report's newest version.
 */
export function goneHandinSettles(
  handin: { phase: string; currentVersion: number | null; goneKeptVersion: number | null },
  latest: { version: number; lines: readonly unknown[]; offPlatform: readonly unknown[]; totalMills: number } | null,
): boolean {
  if ((GONE_SETTLED_PHASES as readonly string[]).includes(handin.phase)) return true;
  return handin.currentVersion !== null && handin.goneKeptVersion !== handin.currentVersion
    && latest !== null && latest.version === handin.currentVersion && versionCountsMoney(latest);
}

/** A report of a shift that is gone (dropped or merged), as the minute pass settles it. */
export interface GoneShiftHandin {
  handinId: number;
  shiftId: number;
  userId: number;
  state: string;
  mergedInto: number | null;
  phase: string;
  currentVersion: number | null;
  /** The version the owner kept in force (0459); null — none. */
  goneKeptVersion: number | null;
  reportDate: string;
}

/**
 * Reports whose shift row was cancelled (dropped) or merged into another: one still waiting (a candidate in its check,
 * «Подтвердите», «Правка» — a first one without a version too), or one whose newest version counts money
 * (`versionCountsMoney`) and is not the version the owner kept in force (0459). The kept mark is asked only of a counted
 * version: a first candidate never handed in a version is settled whatever it.
 */
export async function listHandinsOfGoneShifts(db: Database): Promise<GoneShiftHandin[]> {
  const result = await db.execute<Row>(sql`
    select h.id, h.shift_id, h.user_id, s.state, s.merged_into, h.phase, h.current_version, h.gone_kept_version,
      to_char(h.report_date, 'YYYY-MM-DD') as report_date
    from shift_handins h join shifts s on s.id = h.shift_id
    where s.state in ('dropped', 'merged')
      and (
        h.phase in (${goneSettledPhasesSql})
        or (
          h.gone_kept_version is distinct from h.current_version
          and exists (select 1 from shift_handin_versions v where v.handin_id = h.id and v.version = h.current_version and ${versionCountsMoneySql})
        )
      )
    order by h.id`);
  return result.rows.map((row) => ({
    handinId: num(row.id), shiftId: num(row.shift_id), userId: num(row.user_id), state: String(row.state),
    mergedInto: row.merged_into === null || row.merged_into === undefined ? null : num(row.merged_into), phase: String(row.phase),
    currentVersion: row.current_version === null || row.current_version === undefined ? null : num(row.current_version),
    goneKeptVersion: row.gone_kept_version === null || row.gone_kept_version === undefined ? null : num(row.gone_kept_version),
    reportDate: String(row.report_date),
  }));
}

/**
 * A shift row's state and the shift it joined; `lock` takes it FOR SHARE (after the settlements' lock, before the
 * report's row): a gone shift's report is settled or decided while the shift stays gone. Null — no such row.
 */
export async function findShiftState(db: Database, shiftId: number, options: { lock?: boolean } = {}): Promise<{ state: string; mergedInto: number | null } | null> {
  const result = await db.execute<Row>(sql`select state, merged_into from shifts where id = ${shiftId} ${options.lock === true ? sql`for share` : sql``}`);
  const row = result.rows[0];
  if (row === undefined) return null;
  return { state: String(row.state), mergedInto: row.merged_into === null || row.merged_into === undefined ? null : num(row.merged_into) };
}

/**
 * «Оставить отчёт в силе» (0459): the owner keeps the report's `version` counting while its shift is gone. Only the
 * version that is the report now, and only once; false — the report moved on, or it is kept already.
 */
export async function setHandinGoneKeptVersion(db: Database, input: { handinId: number; version: number }): Promise<boolean> {
  const result = await db.execute(sql`
    update shift_handins set gone_kept_version = ${input.version}, updated_at = clock_timestamp()
    where id = ${input.handinId} and current_version = ${input.version} and gone_kept_version is distinct from ${input.version}::integer`);
  const kept = (result.rowCount ?? 0) > 0;
  // A gone shift's report kept or not is whether the shift was handed in (`listReportedShiftWindows`): its old days live.
  if (kept) await markShiftBookDirtyDaysOfHandin(db, { handinId: input.handinId, reason: "hand-in kept" });
  return kept;
}

/** The shift came back (going or closed again): its report's kept mark is gone with the cause (0459). */
export async function clearHandinGoneKeptVersion(db: Database, input: { shiftId: number }): Promise<number> {
  const result = await db.execute(sql`
    update shift_handins set gone_kept_version = null, updated_at = clock_timestamp()
    where shift_id = ${input.shiftId} and gone_kept_version is not null`);
  return result.rowCount ?? 0;
}

/**
 * How many sales the report counts now (its newest version) that another report of its merge group counts too: the
 * shifts joined into one — the `merged_into` chain from the report's shift up to the shift that remains, and every shift
 * merged into any of them, at any depth (`A → B → C`, `A, C → B`) — each report at its newest version; a line that counts
 * (`amountMills > 0`) and is not said to be in another report (`alreadyIn`). Keeping two reports that count the same
 * sale would count it twice. `shiftId` — the shift the report is on. The chain is walked to its end however long it is;
 * a shift met twice stops it (no loop), and the group below it is walked the same (`union` keeps each shift once).
 */
export async function countMergeGroupSharedSales(db: Database, input: { handinId: number; shiftId: number }): Promise<number> {
  const result = await db.execute<Row>(sql`
    with recursive up (id, merged_into, path) as (
      select id, merged_into, array[id] from shifts where id = ${input.shiftId}
      union all
      select s.id, s.merged_into, up.path || s.id from shifts s join up on s.id = up.merged_into where not (s.id = any(up.path))
    ),
    -- The shift that remains: the one the chain ends at (merged into nothing); a chain that loops (never written so)
    -- stops at its first repeat and is rooted at its far end.
    root as (select id from up order by (merged_into is null) desc, cardinality(path) desc limit 1),
    grp (id) as (
      select id from root
      union
      select s.id from shifts s join grp on s.merged_into = grp.id
    ),
    counted as (
      select distinct h.id as handin_id, (line ->> 'transactionId') as transaction_id
      from shift_handins h
      join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
      cross join lateral jsonb_array_elements(v.lines) as line
      where (h.shift_id in (select id from grp) or h.id = ${input.handinId})
        and (line ->> 'transactionId') ~ '^[0-9]+$'
        and coalesce((line ->> 'amountMills')::bigint, 0) > 0 and line ->> 'alreadyIn' is null
    )
    select count(distinct mine.transaction_id)::int as n
    from counted mine join counted other on other.transaction_id = mine.transaction_id and other.handin_id <> mine.handin_id
    where mine.handin_id = ${input.handinId}`);
  return result.rows[0] === undefined ? 0 : num(result.rows[0].n);
}

/** A merge: the report moves to the shift that remains, when that shift has none of its own. False — it has one. */
export async function moveHandinToShift(db: Database, input: { handinId: number; shiftId: number }): Promise<boolean> {
  // The report leaves one shift for another: both are handed in or not anew (the shift book's old days of each live).
  await markShiftBookDirtyDaysOfHandin(db, { handinId: input.handinId, reason: "hand-in moved" });
  const result = await db.execute(sql`
    update shift_handins set shift_id = ${input.shiftId}, updated_at = clock_timestamp()
    where id = ${input.handinId} and not exists (select 1 from shift_handins other where other.shift_id = ${input.shiftId})`);
  const moved = (result.rowCount ?? 0) > 0;
  if (moved) await markShiftBookDirtyDaysOfHandin(db, { handinId: input.handinId, reason: "hand-in moved" });
  return moved;
}

/** Every open candidate of a report is superseded (its shift is gone). */
export async function supersedeOpenCandidates(db: Database, input: { handinId: number; at: Date }): Promise<number> {
  const result = await db.execute(sql`
    update shift_handin_candidates set superseded_at = ${input.at.toISOString()}::timestamptz
    where handin_id = ${input.handinId} and superseded_at is null and confirmed_at is null`);
  return result.rowCount ?? 0;
}

/** Candidates whose check is not final: open, made since `since`. */
export async function listCandidatesUnderCheck(db: Database, since: Date): Promise<Array<{ candidateId: number; handinId: number; shiftId: number }>> {
  const result = await db.execute<Row>(sql`
    select c.id, c.handin_id, h.shift_id from shift_handin_candidates c join shift_handins h on h.id = c.handin_id
    where c.superseded_at is null and c.hub_checked_at is null and c.made_at >= ${since.toISOString()}::timestamptz
    order by c.id`);
  return result.rows.map((row) => ({ candidateId: num(row.id), handinId: num(row.handin_id), shiftId: num(row.shift_id) }));
}

/** «Исправить» remembers where it came from; «Отмена» clears it. */
export async function setHandinFixingFrom(db: Database, input: { handinId: number; from: "counted" | "confirm" | null }): Promise<void> {
  await db.execute(sql`update shift_handins set fixing_from = ${input.from}, updated_at = clock_timestamp() where id = ${input.handinId}`);
}

/**
 * «Скопировать пост» of one model's post (0427), or of each model named: which version, and when. The report's own mark
 * (the newest copy of any) is kept too, as the readers before 0427 read it. A mark never goes back: an older tab's copy
 * of an older version leaves a newer copy as it is (no false «Пост изменился»).
 */
export async function setHandinPostCopied(db: Database, input: { handinId: number; version: number; at: Date; modelSlugs: readonly string[] }): Promise<void> {
  await db.execute(sql`
    update shift_handins set
      post_copied_at = case when post_copied_version is null or ${input.version}::integer >= post_copied_version then ${input.at.toISOString()}::timestamptz else post_copied_at end,
      post_copied_version = greatest(post_copied_version, ${input.version}::integer), updated_at = clock_timestamp()
    where id = ${input.handinId}`);
  for (const modelSlug of new Set(input.modelSlugs)) {
    await db.execute(sql`
      insert into shift_handin_post_copies (handin_id, model_slug, version, copied_at)
      values (${input.handinId}, ${modelSlug}, ${input.version}, ${input.at.toISOString()}::timestamptz)
      on conflict (handin_id, model_slug) do update set
        version = greatest(shift_handin_post_copies.version, excluded.version),
        copied_at = case when excluded.version >= shift_handin_post_copies.version then excluded.copied_at else shift_handin_post_copies.copied_at end`);
  }
}

/** Reports with at least one model's post copied (0427): when the first copy was made, and which models are copied. */
export async function listHandinsWithPostCopies(db: Database): Promise<Array<{ handinId: number; shiftId: number; userId: number; firstCopiedAt: Date; copied: string[] }>> {
  const result = await db.execute<Row>(sql`
    select h.id, h.shift_id, h.user_id, min(c.copied_at) as first_copied_at, array_agg(c.model_slug order by c.model_slug) as copied
    from shift_handins h join shift_handin_post_copies c on c.handin_id = h.id
    where h.current_version is not null
    group by h.id, h.shift_id, h.user_id`);
  return result.rows.map((row) => ({
    handinId: num(row.id), shiftId: num(row.shift_id), userId: num(row.user_id), firstCopiedAt: date(row.first_copied_at),
    copied: (Array.isArray(row.copied) ? row.copied : []).map(String),
  }));
}

/** Each model's copy of a report's post: which version, when. */
export async function listHandinPostCopies(db: Database, handinId: number): Promise<Array<{ modelSlug: string; version: number; copiedAt: Date }>> {
  const result = await db.execute<Row>(sql`
    select model_slug, version, copied_at from shift_handin_post_copies where handin_id = ${handinId} order by model_slug`);
  return result.rows.map((row) => ({ modelSlug: String(row.model_slug), version: num(row.version), copiedAt: date(row.copied_at) }));
}

/** The models whose post is copied, of each report named (0427): one read for a list of shifts. */
export async function listHandinsCopiedModels(db: Database, handinIds: readonly number[]): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  if (handinIds.length === 0) return out;
  const result = await db.execute<Row>(sql`
    select handin_id, model_slug from shift_handin_post_copies where handin_id = any(${ids(handinIds)}) order by handin_id, model_slug`);
  for (const row of result.rows) out.set(num(row.handin_id), [...(out.get(num(row.handin_id)) ?? []), String(row.model_slug)]);
  return out;
}

/**
 * Posts copied from a version older than the report's newest: one row per model copied (0427); a report copied before
 * 0427 (no model's copy kept) — one row for the whole report, `modelSlug` null.
 */
export async function listHandinsPostCopiedBehind(db: Database): Promise<Array<{ handinId: number; shiftId: number; userId: number; modelSlug: string | null; copied: number; current: number }>> {
  const result = await db.execute<Row>(sql`
    select h.id, h.shift_id, h.user_id, c.model_slug, coalesce(c.version, h.post_copied_version) as copied, h.current_version
    from shift_handins h
    left join shift_handin_post_copies c on c.handin_id = h.id
    where h.post_copied_version is not null and h.current_version is not null
      and coalesce(c.version, h.post_copied_version) < h.current_version
      and (c.handin_id is not null or not exists (select 1 from shift_handin_post_copies any_copy where any_copy.handin_id = h.id))`);
  return result.rows.map((row) => ({
    handinId: num(row.id), shiftId: num(row.shift_id), userId: num(row.user_id), modelSlug: row.model_slug === null || row.model_slug === undefined ? null : String(row.model_slug),
    copied: num(row.copied), current: num(row.current_version),
  }));
}

/**
 * The comments of the latest shifts before this one on any of its pages (a draft's too) that ended at `since` or later
 * (a shift going on has not ended), the newest first and at most `limit`, each with a comment that is not empty — the
 * general one or a model's own (0432): who, both, when. Which of them speaks to this shift's models is the caller's to
 * pick (`modelComment`).
 */
export async function listPreviousShiftComments(
  db: Database,
  input: { shiftId: number; pageLabels: readonly string[]; before: Date; since: Date; limit: number },
): Promise<Array<{ userId: number; comment: string; modelComments: Record<string, string>; at: Date }>> {
  if (input.pageLabels.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select h.user_id, h.comment, h.model_comments, coalesce(h.draft_updated_at, h.submitted_at, h.updated_at) as at
    from shift_handins h join shifts s on s.id = h.shift_id
    where s.id <> ${input.shiftId} and s.started_at < ${input.before.toISOString()}::timestamptz
      and s.ended_at >= ${input.since.toISOString()}::timestamptz
      and (btrim(h.comment) <> '' or exists (select 1 from jsonb_each_text(h.model_comments) as own where btrim(own.value) <> ''))
      and exists (select 1 from jsonb_array_elements(s.pages) as page where page ->> 'pageLabel' = any(${sql.param([...input.pageLabels])}::text[]))
    order by s.started_at desc limit ${input.limit}`);
  return result.rows.map((row) => ({ userId: num(row.user_id), comment: String(row.comment), modelComments: modelCommentsOf(row.model_comments), at: date(row.at) }));
}

/** The notes people wrote on sales in their reports (the newest of each sale): the folded «До 18:00» rows carry them. */
export async function listNotesOfSales(db: Database, transactionIds: readonly number[]): Promise<Map<number, { note: string; userId: number }>> {
  if (transactionIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select distinct on (m.transaction_id) m.transaction_id, m.note, h.user_id
    from shift_handin_marks m join shift_handins h on h.id = m.handin_id
    where m.transaction_id = any(${ids(transactionIds)}) and m.note is not null
    order by m.transaction_id, m.updated_at desc`);
  return new Map(result.rows.map((row) => [num(row.transaction_id), { note: String(row.note), userId: num(row.user_id) }]));
}

/**
 * Since when a handed-in report waits for ChatSpace's statement of this OnlyFans page: the earliest hand-in (`cutoff_at`,
 * which a candidate re-made by the check keeps — so a re-made one is not a new hand-in) of an open candidate whose check
 * has the page in `statement` (made after `since`); null — none waits.
 */
export async function pageStatementAwaitedSince(db: Database, input: { pageLabel: string; since: Date }): Promise<Date | null> {
  const result = await db.execute<Row>(sql`
    select min(c.cutoff_at) as made_at from shift_handin_candidates c
    where c.superseded_at is null and c.hub_checked_at is null and c.made_at >= ${input.since.toISOString()}::timestamptz
      and c.hub_check @> ${JSON.stringify([{ pageLabel: input.pageLabel, state: "statement" }])}::jsonb`);
  const madeAt = result.rows[0]?.made_at;
  return madeAt === null || madeAt === undefined ? null : date(madeAt);
}

/** When ChatSpace's statement of each OnlyFans page was last read back to the newest row Hub holds (0344). */
export async function listStatementPasses(db: Database, pageIds: readonly number[]): Promise<Map<number, Date>> {
  if (pageIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select platform_account_id, ledger_passed_at from onlyfans_feed_poll_leases
    where platform_account_id = any(${ids(pageIds)}) and ledger_passed_at is not null`);
  return new Map(result.rows.map((row) => [num(row.platform_account_id), date(row.ledger_passed_at)]));
}

/** Open sightings whose sale Hub now holds (the same page and platform reference). */
export async function listSightingsHubNowHolds(db: Database, limit: number): Promise<Array<{ sightingId: number; transactionId: number }>> {
  const result = await db.execute<Row>(sql`
    select s.id as sighting_id, t.id as transaction_id
    from sale_sightings s join transactions t on t.platform_account_id = s.page_id and t.transaction_id = s.platform_ref
    where s.matched_transaction_id is null
    order by s.id limit ${limit}`);
  return result.rows.map((row) => ({ sightingId: num(row.sighting_id), transactionId: num(row.transaction_id) }));
}

/** Sightings still not in Hub, seen first before `before` (the 48-hour line), with their page. */
export async function listSightingsUnmatchedSince(db: Database, before: Date): Promise<Array<{ id: number; pageId: number; pageLabel: string; kind: string; netMills: number; occurredAt: Date }>> {
  const result = await db.execute<Row>(sql`
    select s.id, s.page_id, p.label, s.kind, s.net_mills, s.occurred_at
    from sale_sightings s join pages p on p.id = s.page_id
    where s.matched_transaction_id is null and s.first_seen_at < ${before.toISOString()}::timestamptz
    order by s.id`);
  return result.rows.map((row) => ({
    id: num(row.id), pageId: num(row.page_id), pageLabel: String(row.label), kind: String(row.kind), netMills: num(row.net_mills), occurredAt: date(row.occurred_at),
  }));
}

/** «В общак» said of one's own sale (a mark `pot`) that no active decision of the owner settled yet. */
export async function listOpenPotOffers(db: Database): Promise<Array<{ handinId: number; shiftId: number; userId: number; transactionId: number; pageId: number; kind: string; netMills: number; occurredAt: Date }>> {
  const result = await db.execute<Row>(sql`
    select m.handin_id, h.shift_id, h.user_id, m.transaction_id, t.platform_account_id, t.canonical_type::text as kind,
      t.creator_net_amount_mills, t.occurred_at
    from shift_handin_marks m
    join shift_handins h on h.id = m.handin_id
    join transactions t on t.id = m.transaction_id
    where m.statement = 'pot'
      and not exists (select 1 from sale_owner_decisions d where d.transaction_id = m.transaction_id and d.state = 'active')
      and not exists (
        select 1 from sale_homes s
        join pot_distribution_parts part on part.transaction_id = s.transaction_id
        join pot_distributions posted on posted.id = part.distribution_id and posted.reversed_at is null
        where s.transaction_id = m.transaction_id and s.home = 'pot')
    order by m.transaction_id`);
  return result.rows.map((row) => ({
    handinId: num(row.handin_id), shiftId: num(row.shift_id), userId: num(row.user_id), transactionId: num(row.transaction_id),
    pageId: num(row.platform_account_id), kind: String(row.kind), netMills: num(row.creator_net_amount_mills), occurredAt: date(row.occurred_at),
  }));
}

/**
 * A later hand-in can receive a share under any login of the same person. Every positive part must
 * have landed exactly once, in the right model and (when bound) the exact destination shift.
 */
export async function countLateSales(db: Database, input: { since: Date }): Promise<Array<{ handinId: number; lateSales: number; current: number }>> {
  const result = await db.execute<Row>(sql`
    with landed as materialized (
      select l->>'transactionId' as sale, (l->>'amountMills')::bigint as mills, h.shift_id, h.user_id,
        coalesce(h.person_id, pl.person_id) as person_id, sh.pages
      from shift_handins h
      join shifts sh on sh.id = h.shift_id
      join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
      left join person_logins pl on pl.user_id = h.user_id
      cross join lateral jsonb_array_elements(v.lines) l
      where h.state = 'submitted' and l->>'transactionId' is not null and (l->>'amountMills')::bigint > 0
    ), reports as materialized (
      select h.id, h.shift_id, h.late_sales, sh.started_at, sh.ended_at
      from shift_handins h join shifts sh on sh.id = h.shift_id
      where h.state = 'submitted' and sh.started_at >= ${input.since.toISOString()}::timestamptz
    ), origins as materialized (
      select distinct h.id, s.transaction_id, s.page_id, s.shares
      from reports h join sale_homes s on s.occurred_at >= h.started_at - interval '1 day'
        and s.occurred_at < h.ended_at + interval '7 days'
      join lateral jsonb_array_elements(s.shares) share on share->>'shiftId' = h.shift_id::text
      where (share->>'mills')::bigint > 0
    ), missing as (
      select o.id, o.transaction_id from origins o
      cross join lateral jsonb_array_elements(o.shares) expected
      join pages src on src.id = o.page_id
      left join person_logins pl on pl.user_id = (expected->>'userId')::bigint
      left join sale_owner_decisions d on d.transaction_id = o.transaction_id and d.state = 'active'
      left join sale_decision_deliveries x on x.decision_id = d.id and x.recipient_user_id = (expected->>'userId')::bigint
      left join landed a on a.sale = o.transaction_id::text and
        (a.user_id = (expected->>'userId')::bigint or a.person_id = pl.person_id)
      -- A share whose decision is still being delivered is not late yet (the stuck ones are listStuckDeliveries').
      where (expected->>'mills')::bigint > 0 and coalesce(x.state, '') <> 'pending'
      group by o.id, o.transaction_id, expected
      having count(a.sale) <> 1 or not bool_and(
        a.mills = (expected->>'mills')::bigint and (x.shift_id is null or a.shift_id = x.shift_id)
        and exists (select 1 from jsonb_array_elements(a.pages) pg
          join pages p on p.label = pg->>'pageLabel' where p.model_id = src.model_id))
    )
    select h.id as handin_id, h.late_sales as current, count(distinct m.transaction_id)::int as n
    from reports h left join missing m on m.id = h.id
    group by h.id, h.late_sales`);
  return result.rows.map((row) => ({ handinId: num(row.handin_id), lateSales: num(row.n), current: num(row.current) }));
}

export async function setHandinLateSales(db: Database, input: { handinId: number; lateSales: number }): Promise<void> {
  await db.execute(sql`update shift_handins set late_sales = ${input.lateSales}, updated_at = clock_timestamp() where id = ${input.handinId}`);
}

/** The report's «после сдачи» mark (0413). */
export async function findHandinLateSales(db: Database, handinId: number): Promise<number> {
  const result = await db.execute<Row>(sql`select late_sales from shift_handins where id = ${handinId}`);
  return result.rows[0] === undefined ? 0 : num(result.rows[0].late_sales);
}

/** The newest version of every report holding each sale, with what it says of the line (who took a given sale back). */
export async function listCurrentWordsOfSales(db: Database, transactionIds: readonly number[]): Promise<Array<{ userId: number; transactionId: number; statement: string | null }>> {
  if (transactionIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select h.user_id, (line ->> 'transactionId')::bigint as transaction_id, line ->> 'statement' as statement
    from shift_handins h
    join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    cross join lateral jsonb_array_elements(v.lines) as line
    where (line ->> 'transactionId') ~ '^[0-9]+$' and (line ->> 'transactionId')::bigint = any(${ids(transactionIds)})`);
  return result.rows.map((row) => ({ userId: num(row.user_id), transactionId: num(row.transaction_id), statement: row.statement === null ? null : String(row.statement) }));
}
