import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { AUTOMATED_TEXT_PREFIX_CHARS } from "./message-authorship.ts";
import { livePageSql, testPageSql } from "./realm.ts";
import { broadcastCtesSql, notOwnAccountChatSql, notOwnAccountMessageSql, ppvBoughtSql, seenMessageSql, sentMediaKeySql } from "./shift-sql.ts";

// The reads of Команда → «Разбор смены» (apps/runtime services/shift-review.ts):
// the chats a chatter's shift touched with their messages, who sent each page
// message, the fans, their money, and the AI texts of the shift. Read-only,
// database only; the shift itself is services/chatter-shifts.ts's.
//
// A mass message is the one of chatter-numbers.ts: a Fansly mass message
// (message_type 2), one text with the same price and files sent to
// `burstMinChats` chats of the page or more in its clock hour, or a broadcast
// with names (`broadcastCtesSql`: one file set at one price from one sender to
// `burstMinChats` chats within an hour, but for a message with a live answer).
// A Hi greeting (`composed_with` 'hi': sent with the button, from the page's
// set to a new fan) never is and counts towards none, though the set's texts
// repeat by design: it is the chatter's own work (owner, 2026-11-08).
//
// A reported send (client_send_attributions) the archive does not hold is
// taken from the page's socket (dm_live_messages, Fansly) when the socket saw
// it: Fansly may never hand the archive a message of a chat it later refuses or
// drops from sync, and the fan's wait still ended then. The archive's copy
// wins once it is there.
//
// A deleted message stays, with its text and when it was deleted: a Fansly
// deletion keeps the text. One deleted within `unseenSeconds` of being sent is
// not `seen`: it brings in no chat and leaves no fan waiting. A deletion that
// came before the message's content (a content_pending stub, no text) stays
// only when seen: the quick ones are recalls, nothing to show.

/** At least three characters that are no space, punctuation or control. */
const THREE_CHARACTERS = Array.from({ length: 3 }, () => "[^[:space:][:punct:][:cntrl:]]").join("[[:space:][:punct:][:cntrl:]]*");

export interface ShiftReviewMessageRow {
  pageId: number;
  platform: string;
  conv: string;
  ref: string;
  at: Date;
  sent: boolean;
  text: string;
  priceMills: number | null;
  tipMills: number | null;
  media: number;
  fanNativeId: string | null;
  /** A Fansly mass message or a burst. */
  mass: boolean;
  /** The reported author (client_send_attributions); null — none. */
  authorId: number | null;
  authorName: string | null;
  /** A PPV of the page (a price, or `pricedHint`): bought; null for the rest. */
  bought: boolean | null;
  /** Not in the archive: the page socket's copy of a reported send (no price). */
  unarchived: boolean;
  /** When the platform said it was deleted; null — not deleted. */
  deletedAt: Date | null;
  /** A page message sent by the Hi button (anyone's): a greeting, no word in a conversation. */
  hi: boolean;
  /**
   * A page message the sender's extension reported priced (`client_send_attributions.priced`) though it has no price
   * here: the socket's copy of a send the archive does not hold yet (`unarchived`), or an archive row that names no
   * price. Its purchase is read as a priced one's (`bought`). A message with a price is `priceMills`.
   */
  pricedHint: boolean;
  /**
   * A file, or at least 3 characters that are no space, punctuation or control: told before any text is hidden
   * (`texts`), so a colleague's follow-up of a PPV counts whatever text the read returns.
   */
  meaningful: boolean;
}

/**
 * Every message, from `horizonHours` before the shift to its end, of the chats of
 * the shift's pages where, within [from, to), `userId` sent, and — on the pages
 * the shift worked (`workedPageIds`) — where the fan wrote or the fan's message
 * was the last one before `from`. A tab only looked at brings in the chats the
 * person wrote in, not the whole page a colleague kept. A chat with another page
 * of ours is no fan's and is left out. Oldest first; a reported send the archive
 * lacks comes from the page's socket (`unarchived`).
 */
export async function listShiftReviewMessages(
  db: Database,
  input: {
    userId: number; pageIds: readonly number[]; workedPageIds: readonly number[]; from: Date; to: Date; horizonHours: number; burstMinChats: number;
    /**
     * Per-page watch windows `[from, to)` for the `worked` pages (incoming fan messages and inherited waits before
     * `from` are filtered per page). When omitted, every page in `workedPageIds` uses `[input.from, input.to)`.
     */
    workedWindows?: ReadonlyArray<{ pageId: number; from: Date; to: Date }>;
    /** A message deleted sooner than this after it was sent is not seen. */
    deletedUnseenSeconds: number;
    /** A broadcast's message with this many words of its own or more is personal. */
    broadcastOwnWords: number;
    /**
     * `authorless` — the text only of a page message without an author (an automated one is told by it), '' for the rest;
     * `mine` — those and the person's own (where each came from: «ИИ без правки»): the shift's numbers read no other
     * text. Absent — every text.
     */
    texts?: "all" | "authorless" | "mine";
    /**
     * A going shift's read (services/shift-live.ts): the fans' messages the page's socket saw that the archive does not
     * hold yet (Fansly's `dm_live_messages`, incoming, not deleted, not refused by its check), as the archive's would be
     * read. Off by default: a closed shift's numbers read the archive alone.
     */
    liveIncoming?: boolean;
    /** Chats read whatever their messages (a paid fan whose own last message is older than the horizon). */
    extraChats?: ReadonlyArray<{ pageId: number; conv: string }>;
  },
): Promise<ShiftReviewMessageRow[]> {
  if (input.pageIds.length === 0) return [];
  const allTexts = input.texts === undefined || input.texts === "all";
  const mineTexts = input.texts === "mine";
  const pages = sql`${sql.param(input.pageIds.map(String))}::bigint[]`;
  const windows = input.workedWindows ?? input.workedPageIds.map((pageId) => ({ pageId, from: input.from, to: input.to }));
  const windowPageIds = sql`${sql.param(windows.map((window) => String(window.pageId)))}::bigint[]`;
  const windowFroms = sql`${sql.param(windows.map((window) => window.from.toISOString()))}::timestamptz[]`;
  const windowTos = sql`${sql.param(windows.map((window) => window.to.toISOString()))}::timestamptz[]`;
  const from = sql`${input.from.toISOString()}::timestamptz`;
  const to = sql`${input.to.toISOString()}::timestamptz`;
  const horizon = sql`${from} - make_interval(hours => ${input.horizonHours})`;
  const extraChats = input.extraChats ?? [];
  const result = await db.execute<{
    page_id: string | number; platform: string; conv: string; ref: string; at: Date | string; sent: boolean; text: string | null;
    price_mills: string | number | null; tip_mills: string | number | null; media: string | number; fan_native_id: string | null;
    mass: boolean; author_id: string | number | null; author_name: string | null; bought: boolean | null; unarchived: boolean;
    deleted_at: Date | string | null; hi: boolean; priced_hint: boolean; meaningful: boolean;
  }>(sql`
    with unarchived_sends as materialized (
      select a.page_id, a.platform, a.platform_message_id, a.fan_ref, a.priced, a.user_id, a.observed_at, a.composed_with
      from client_send_attributions a
      where a.platform = 'fansly' and a.page_id = any(${pages})
        and a.observed_at > ${horizon} - interval '1 hour' and a.observed_at < ${to} + interval '1 hour'
        and not exists (
          select 1 from message_archive m where m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id)
    ),
    page_msgs as materialized (
      select m.account_id as page_id, m.platform, m.conversation_ref as conv, m.message_ref as ref, m.occurred_at as at,
        m.is_sent_by_me as sent, m.message_type, m.text_plain, m.price_mills, m.is_tip, m.tip_amount_mills, m.fan_native_id,
        case when jsonb_typeof(m.media_metadata) = 'array' then jsonb_array_length(m.media_metadata) else 0 end as media,
        false as unarchived, m.deleted_at, ${seenMessageSql("m", input.deletedUnseenSeconds)} as seen, ${sentMediaKeySql("m")} as media_key,
        a.composed_with is not distinct from 'hi' as hi,
        coalesce(a.priced, false) as priced_hint, a.user_id as author_id, a.observed_at as reported_at
      from message_archive m
      -- The reported send of a page message, joined once: its author, whether it was a Hi greeting and priced.
      left join client_send_attributions a
        on m.is_sent_by_me and a.page_id = m.account_id and a.platform = m.platform and a.platform_message_id = m.message_ref
      where m.account_id = any(${pages}) and m.conversation_ref is not null
        and (not m.content_pending or ${seenMessageSql("m", input.deletedUnseenSeconds)})
        and m.occurred_at > ${horizon} and m.occurred_at < ${to}
        and ${notOwnAccountMessageSql("m")}
      union all
      -- A reported send the archive has no row of (deleted or not): the socket's copy, deleted there or not.
      select l.page_id, a.platform, l.platform_conversation_id as conv, l.platform_message_id as ref, l.created_at as at,
        true as sent, l.message_type, l.content as text_plain, null::bigint as price_mills, false as is_tip, null::bigint as tip_amount_mills,
        null::text as fan_native_id,
        case when jsonb_typeof(l.attachments) = 'array' then jsonb_array_length(l.attachments) else 0 end as media,
        true as unarchived, l.deleted_at,
        l.deleted_at is null or l.deleted_at >= l.created_at + make_interval(secs => ${input.deletedUnseenSeconds}) as seen,
        '' as media_key, a.composed_with is not distinct from 'hi' as hi,
        coalesce(a.priced, false) as priced_hint, a.user_id as author_id, a.observed_at as reported_at
      from unarchived_sends a
      -- The socket row of each send by its primary key; "offset 0" keeps the planner from turning this back into a hash
      -- join over a scan of the whole socket table.
      cross join lateral (
        select x.* from dm_live_messages x
        where x.page_id = a.page_id and x.platform_message_id = a.platform_message_id
        offset 0
      ) l
      where l.is_sent_by_page and l.platform_conversation_id is not null
        and l.created_at > ${horizon} and l.created_at < ${to}
        and ${notOwnAccountChatSql({ pageId: "a.page_id", platform: "a.platform", conv: "l.platform_conversation_id", fan: "a.fan_ref" })}
      ${input.liveIncoming === true ? sql`
      union all
      -- A going shift: a fan's message the page's socket saw that the archive does not hold yet. The predicate is the
      -- partial index's of 0460 (incoming, with a time); the archive's row, once there, wins by its primary key.
      select l.page_id, lp.platform, l.platform_conversation_id as conv, l.platform_message_id as ref, l.created_at as at,
        false as sent, l.message_type, l.content as text_plain, null::bigint as price_mills, false as is_tip, null::bigint as tip_amount_mills,
        l.sender_platform_user_id as fan_native_id,
        case when jsonb_typeof(l.attachments) = 'array' then jsonb_array_length(l.attachments) else 0 end as media,
        true as unarchived, l.deleted_at, true as seen, '' as media_key, false as hi, false as priced_hint,
        null::bigint as author_id, null::timestamptz as reported_at
      from dm_live_messages l
      join pages lp on lp.id = l.page_id and lp.platform = 'fansly'
      where l.page_id = any(${pages}) and not l.is_sent_by_page and l.created_at is not null
        and l.created_at > ${horizon} and l.created_at < ${to}
        and l.deleted_at is null and l.confirm_outcome is distinct from 'not_found'
        and l.platform_conversation_id is not null
        and not exists (
          select 1 from message_archive m where m.account_id = l.page_id and m.platform = lp.platform and m.message_ref = l.platform_message_id)
        and ${notOwnAccountChatSql({ pageId: "l.page_id", platform: "lp.platform", conv: "l.platform_conversation_id", fan: "l.sender_platform_user_id" })}` : sql``}
    ),
    worked_windows as (
      select * from unnest(${windowPageIds}, ${windowFroms}, ${windowTos}) as w(page_id, w_from, w_to)
    ),
    chats as materialized (
      select pm.page_id, pm.conv
      from page_msgs pm
      join worked_windows w on w.page_id = pm.page_id
      where pm.at >= w.w_from and pm.at < w.w_to and not pm.sent and pm.seen
      union
      select pm.page_id, pm.conv from page_msgs pm
      where pm.author_id = ${input.userId} and pm.reported_at >= ${from} and pm.reported_at < ${to}
      union
      select page_id, conv from (
        select distinct on (pm.page_id, pm.conv) pm.page_id, pm.conv, pm.sent
        from page_msgs pm
        join worked_windows w on w.page_id = pm.page_id
        where pm.at < w.w_from and pm.seen
        order by pm.page_id, pm.conv, pm.at desc, pm.ref desc
      ) last where not last.sent
      ${extraChats.length === 0 ? sql`` : sql`
      union
      select x.page_id, x.conv
      from unnest(${sql.param(extraChats.map((chat) => String(chat.pageId)))}::bigint[], ${sql.param(extraChats.map((chat) => chat.conv))}::text[])
        as x(page_id, conv)`}
    ),
    shaped as materialized (
      select pm.*, md5(coalesce(pm.text_plain, '') || '|' || coalesce(pm.price_mills, 0)::text || '|' || pm.media::text) as shape
      from page_msgs pm
      where pm.sent and not pm.hi
    ),
    bursts as materialized (
      select page_id, shape, date_trunc('hour', at) as hour
      from shaped
      where coalesce(message_type, 1) <> 2
      group by 1, 2, 3
      having count(distinct conv) >= ${input.burstMinChats}
    ),
    picked as materialized (
      select pm.* from page_msgs pm
      where (pm.page_id, pm.conv) in (select page_id, conv from chats)
    ),
    -- A broadcast is told within the sends of one file set at one price on a page (and one sender): only the sets the
    -- chats shown sent can make one of their messages mass, so only those sets' sends are weighed — every chat of theirs.
    broadcast_msgs as materialized (
      select pm.* from page_msgs pm
      where pm.sent and pm.media_key <> '' and (pm.page_id, pm.media_key, coalesce(pm.price_mills, 0)) in (
        select q.page_id, q.media_key, coalesce(q.price_mills, 0) from picked q where q.sent and q.media_key <> '')
    ),
    ${broadcastCtesSql("broadcast_msgs", { minChats: input.burstMinChats, ownWords: input.broadcastOwnWords })}
    select p.page_id, p.platform, p.conv, p.ref, p.at, p.sent,
      case when ${allTexts}::boolean or (p.sent and p.author_id is null) or (${mineTexts}::boolean and p.sent and p.author_id = ${input.userId})
        -- As much as the automated-text rule reads (message-authorship.ts): an automated message is told here by its text.
        then left(p.text_plain, ${sql.raw(String(AUTOMATED_TEXT_PREFIX_CHARS))}) end as text,
      case when p.sent and p.price_mills > 0 then p.price_mills end as price_mills,
      case when not p.sent and p.is_tip and p.tip_amount_mills > 0 then p.tip_amount_mills end as tip_mills,
      p.media, p.fan_native_id,
      p.sent and not p.hi and (coalesce(p.message_type, 1) = 2 or exists (
        select 1 from bursts b
        where b.page_id = p.page_id and b.hour = date_trunc('hour', p.at)
          and b.shape = md5(coalesce(p.text_plain, '') || '|' || coalesce(p.price_mills, 0)::text || '|' || p.media::text))
        or exists (select 1 from broadcast_refs r where r.page_id = p.page_id and r.ref = p.ref)) as mass,
      p.author_id, u.username as author_name, p.unarchived, p.deleted_at, p.hi,
      -- Priced by the sender's extension while the archive names no price (a socket copy, or an archive row without one).
      p.sent and coalesce(p.price_mills, 0) <= 0 and p.priced_hint as priced_hint,
      -- Before the text is hidden below: whether a page message says anything (a follow-up of a PPV, the rules').
      -- Three characters that are none of these, whatever stands between them: the match ends at the third.
      p.media > 0 or coalesce(p.text_plain, '') ~ ${THREE_CHARACTERS} as meaningful,
      case when not (p.sent and (coalesce(p.price_mills, 0) > 0 or p.priced_hint)) then null
        else ${ppvBoughtSql({ pageId: "p.page_id", platform: "p.platform", ref: "p.ref", conv: "p.conv", at: "p.at" })}
      end as bought
    from picked p
    left join users u on u.id = p.author_id
    order by p.page_id, p.conv, p.at, p.ref`);
  const num = (value: string | number | null) => (value === null ? null : Number(value));
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    platform: row.platform,
    conv: row.conv,
    ref: row.ref,
    at: new Date(row.at),
    sent: row.sent,
    text: row.text ?? "",
    priceMills: num(row.price_mills),
    tipMills: num(row.tip_mills),
    media: Number(row.media),
    fanNativeId: row.fan_native_id,
    mass: row.mass,
    authorId: num(row.author_id),
    authorName: row.author_name,
    bought: row.bought,
    unarchived: row.unarchived,
    deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at),
    hi: row.hi === true,
    pricedHint: row.priced_hint === true,
    meaningful: row.meaningful === true,
  }));
}

export interface ShiftReviewSendRow {
  pageId: number;
  platform: string;
  ref: string;
  /** The chat: Fansly's group; null on OnlyFans, whose chat is the fan (`fanRef`, the archive's conversation_ref there). */
  conversationRef: string | null;
  fanRef: string;
  composedWith: string | null;
  edited: boolean | null;
  observedAt: Date;
  inArchive: boolean;
  /** The page's socket saw it (Fansly; deleted there or not). */
  inSocket: boolean;
  /** In the archive, deleted after it was sent. */
  deleted: boolean;
}

/** `userId`'s reported sends on the pages in [from, to). */
export async function listShiftReviewSends(
  db: Database,
  input: { userId: number; pageIds: readonly number[]; from: Date; to: Date },
): Promise<ShiftReviewSendRow[]> {
  if (input.pageIds.length === 0) return [];
  const result = await db.execute<{
    page_id: string | number; platform: string; ref: string; conversation_ref: string | null; fan_ref: string; composed_with: string | null;
    edited: boolean | null; observed_at: Date | string; in_archive: boolean; in_socket: boolean; deleted: boolean;
  }>(sql`
    select a.page_id, a.platform, a.platform_message_id as ref, a.conversation_ref, a.fan_ref, a.composed_with, a.edited, a.observed_at,
      exists (select 1 from message_archive m where m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id) as in_archive,
      a.platform = 'fansly' and exists (
        select 1 from dm_live_messages l where l.page_id = a.page_id and l.platform_message_id = a.platform_message_id) as in_socket,
      exists (select 1 from message_archive m where m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id
        and m.deleted_at is not null) as deleted
    from client_send_attributions a
    where a.user_id = ${input.userId} and a.page_id = any(${sql.param(input.pageIds.map(String))}::bigint[])
      and a.observed_at >= ${input.from.toISOString()}::timestamptz and a.observed_at < ${input.to.toISOString()}::timestamptz`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    platform: row.platform,
    ref: row.ref,
    conversationRef: row.conversation_ref,
    fanRef: row.fan_ref,
    composedWith: row.composed_with,
    edited: row.edited,
    observedAt: new Date(row.observed_at),
    inArchive: row.in_archive,
    inSocket: row.in_socket,
    deleted: row.deleted,
  }));
}

export interface ShiftReviewFanRow {
  pageId: number;
  conv: string;
  fanId: number | null;
  fanRef: string | null;
  username: string | null;
  displayName: string | null;
  lifetimeNetMills: number | null;
  shiftNetMills: number;
}

/** The fan of each chat: the thread's partner, their all-time net on the page and their net within [from, to). */
export async function listShiftReviewFans(
  db: Database,
  input: { chats: ReadonlyArray<{ pageId: number; conv: string }>; from: Date; to: Date },
): Promise<ShiftReviewFanRow[]> {
  if (input.chats.length === 0) return [];
  const pageIds = sql.param(input.chats.map((chat) => String(chat.pageId)));
  const convs = sql.param(input.chats.map((chat) => chat.conv));
  const result = await db.execute<{
    page_id: string | number; conv: string; fan_id: string | number | null; fan_ref: string | null; username: string | null;
    display_name: string | null; lifetime_net: string | number | null; shift_net: string | number | null;
  }>(sql`
    with wanted as (
      select * from unnest(${pageIds}::bigint[], ${convs}::text[]) as w(page_id, conv)
    )
    select w.page_id, w.conv, t.fan_id, coalesce(t.partner_platform_user_id, f.platform_user_id) as fan_ref,
      coalesce(f.username, t.partner_username) as username, coalesce(f.display_name, t.partner_display_name) as display_name,
      l.creator_net_amount_mills as lifetime_net,
      (select sum(x.creator_net_amount_mills) from transactions x
        where x.platform_account_id = w.page_id and x.fan_id = t.fan_id and x.is_active and x.gross_amount_mills > 0
          and x.occurred_at >= ${input.from.toISOString()}::timestamptz and x.occurred_at < ${input.to.toISOString()}::timestamptz) as shift_net
    from wanted w
    left join page_dm_threads t on t.platform_account_id = w.page_id and t.platform_conversation_id = w.conv
    left join fans f on f.id = t.fan_id
    left join fan_spend_lifetime l on l.platform_account_id = w.page_id and l.fan_id = t.fan_id`);
  const num = (value: string | number | null) => (value === null ? null : Number(value));
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    conv: row.conv,
    fanId: num(row.fan_id),
    fanRef: row.fan_ref,
    username: row.username,
    displayName: row.display_name,
    lifetimeNetMills: num(row.lifetime_net),
    shiftNetMills: num(row.shift_net) ?? 0,
  }));
}

/** A fan's language is told by this many of their last messages: a chat's whole history is never read for it. */
const FAN_LANGUAGE_MESSAGES = 100;

/**
 * Of these chats, the ones whose fan writes Russian: in Russian letters in at least a quarter of their last
 * `FAN_LANGUAGE_MESSAGES` messages before `before` (deleted ones too) — a fan quiet for days still writes Russian, so
 * the shift's own window cannot say it, and one Russian word among a hundred English messages is not that. By
 * `<page id>:<conversation ref>`.
 */
export async function listChatsFanWroteRussian(
  db: Database,
  input: { chats: ReadonlyArray<{ pageId: number; conv: string }>; before: Date },
): Promise<Set<string>> {
  const { chats } = input;
  if (chats.length === 0) return new Set();
  const result = await db.execute<{ page_id: string | number; conv: string }>(sql`
    select w.page_id, w.conv
    from unnest(${sql.param(chats.map((chat) => String(chat.pageId)))}::bigint[], ${sql.param(chats.map((chat) => chat.conv))}::text[]) as w(page_id, conv)
    cross join lateral (
      select count(*) as fan, count(*) filter (where last.text_plain ~ '[А-Яа-яЁё]') as russian
      from (
        select m.text_plain from message_archive m
        where m.account_id = w.page_id and m.conversation_ref = w.conv and not m.is_sent_by_me
          and m.occurred_at < ${input.before.toISOString()}::timestamptz
        order by m.occurred_at desc
        limit ${FAN_LANGUAGE_MESSAGES}
      ) last
    ) c
    where c.russian > 0 and c.russian * 4 >= c.fan`);
  return new Set(result.rows.map((row) => `${row.page_id}:${row.conv}`));
}

/**
 * The texts of every page's automated messages (a welcome after a follow, a renewal) of one realm (realm.ts): such a
 * message answers nobody. Every page's of the realm, as the shift audit does: an OnlyFans page has no rows of its own
 * and sends the Fansly page's welcome. A test page's template never reaches a live read, nor a live one a test read.
 */
export async function listAllAutomatedTexts(db: Database, realm: "live" | "test" = "live"): Promise<string[]> {
  const ofRealm = realm === "test" ? testPageSql(sql`a.page_id`) : livePageSql(sql`a.page_id`);
  const result = await db.execute<{ message_text: string }>(sql`
    select distinct a.message_text from page_automated_messages a where a.parse_ok and a.message_text is not null and ${ofRealm}`);
  return result.rows.map((row) => String(row.message_text));
}

/** The pages by label: id and platform. */
export async function listPagesByLabels(db: Database, labels: readonly string[]): Promise<Array<{ id: number; label: string; platform: string }>> {
  if (labels.length === 0) return [];
  const result = await db.execute<{ id: string | number; label: string; platform: string }>(sql`
    select id, label, platform from pages where label = any(${sql.param([...labels])}::text[])`);
  return result.rows.map((row) => ({ id: Number(row.id), label: row.label, platform: row.platform }));
}

export interface ShiftReviewGenerationRow {
  generationRef: string;
  feature: string;
  pageId: number | null;
  conv: string | null;
  fanRef: string | null;
  createdAt: Date;
  completion: string;
  /** A Fix's draft (`<current_draft>` of its prompt); null for the rest. */
  draft: string | null;
}

/** The person's AI texts on the pages in [from, to) of the features a chatter sends from. */
export async function listShiftReviewGenerations(
  db: Database,
  input: { userId: number; pageIds: readonly number[]; from: Date; to: Date; features: readonly string[] },
): Promise<ShiftReviewGenerationRow[]> {
  if (input.pageIds.length === 0) return [];
  const result = await db.execute<{
    generation_ref: string; feature: string; page_id: string | number | null; conversation_ref: string | null; fan_ref: string | null;
    created_at: Date | string; completion: string; draft: string | null;
  }>(sql`
    select g.generation_ref, g.feature::text as feature, g.page_id, g.conversation_ref, g.fan_ref, g.created_at, g.completion,
      case when g.feature::text = 'improve-draft' then (
        select substring(string_agg(bl->>'text', E'\n') from '<current_draft>\\s*(.*?)\\s*</current_draft>')
        from jsonb_array_elements(g.prompt_blocks) b, jsonb_array_elements(b->'blocks') bl
        where b->>'role' = 'user') end as draft
    from ai_generation_content g
    where g.user_id = ${input.userId} and g.page_id = any(${sql.param(input.pageIds.map(String))}::bigint[])
      and g.created_at >= ${input.from.toISOString()}::timestamptz and g.created_at < ${input.to.toISOString()}::timestamptz
      and g.feature::text = any(${sql.param([...input.features])}::text[])
    order by g.created_at`);
  return result.rows.map((row) => ({
    generationRef: row.generation_ref,
    feature: row.feature,
    pageId: row.page_id === null ? null : Number(row.page_id),
    conv: row.conversation_ref,
    fanRef: row.fan_ref,
    createdAt: new Date(row.created_at),
    completion: row.completion,
    draft: row.draft,
  }));
}

/**
 * The generation each sent message came from, as the extension's acceptance
 * telemetry says (`desktop.ai_acceptance`, lifecycle `sent`; only from
 * browsers whose data consent is on). By the generation's page and the
 * platform message id (`<page id>:<ref>`): a message id names a message on its
 * page only, and a link to another page's AI text is no link.
 */
export async function listSentGenerationLinks(
  db: Database,
  input: { refs: readonly string[]; from: Date; to: Date },
): Promise<Map<string, string>> {
  if (input.refs.length === 0) return new Map();
  const result = await db.execute<{ page_id: string | number; ref: string; generation_ref: string }>(sql`
    select distinct on (g.page_id, o.payload->>'platformMessageId')
      g.page_id, o.payload->>'platformMessageId' as ref, o.payload->>'generationRef' as generation_ref
    from observations o
    join ai_generation_content g on g.generation_ref = o.payload->>'generationRef'
    where o.kind = 'desktop.ai_acceptance'
      and o.received_at >= ${input.from.toISOString()}::timestamptz and o.received_at < ${input.to.toISOString()}::timestamptz
      and o.payload->>'lifecycle' = 'sent' and o.payload->>'generationRef' is not null
      and o.payload->>'platformMessageId' = any(${sql.param([...input.refs])}::text[])
      and g.page_id is not null
    order by g.page_id, o.payload->>'platformMessageId', o.id`);
  return new Map(result.rows.map((row) => [`${row.page_id}:${row.ref}`, row.generation_ref]));
}
