import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { isTransactionHandle } from "../liveness-commit.ts";
import type { ShiftReviewSendRow } from "./chatter-numbers.ts";
import { AUTOMATED_TEXT_PREFIX_CHARS } from "./message-authorship.ts";
import {
  ARCHIVED_COLUMNS, MICROS_PER_MS, byMoment, compareRefs, listOwnChats, listPageMessages, listPageSends, listSendsOfMessages, meaningfulText, messageOf, microsSql,
  type MessageRow, type PageMessage, type PageSend,
} from "./page-messages.ts";
import type { TapeOver, TapeStretch } from "./page-tape.ts";
import { chatsOfShift, mailingRefs, type PageWindow } from "./shift-messages.ts";
import { ppvBoughtSql } from "./shift-sql.ts";

// The reads of Команда → «Разбор смены» (apps/runtime services/shift-review.ts):
// the chats a chatter's shift touched with their messages, who sent each page
// message, the fans, their money, and the AI texts of the shift. Read-only,
// database only; the shift itself is services/chatter-shifts.ts's.
//
// A mass message is the one of chatter-numbers.ts: a Fansly mass message
// (message_type 2), one text with the same price and files sent to
// `burstMinChats` chats of the page or more in its clock hour, or a broadcast
// with names: `mailingRefs` of shift-messages.ts, where the shift's chats are
// told too.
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

/** Per-page watch windows `[from, to)` of the pages the shift worked. */
export type WorkedWindows = ReadonlyArray<{ pageId: number; from: Date; to: Date }>;

export interface ShiftMessagesInput {
  userId: number; pageIds: readonly number[]; workedPageIds: readonly number[]; from: Date; to: Date; horizonHours: number; burstMinChats: number;
  /**
   * The windows of the `worked` pages (incoming fan messages and inherited waits before `from` are filtered per page).
   * When omitted, every page in `workedPageIds` uses `[input.from, input.to)`. Told later than the rest, the messages of
   * `workedPageIds` are asked for without waiting.
   */
  workedWindows?: WorkedWindows | Promise<WorkedWindows>;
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
   * A going shift's read (services/shift-live-facts.ts): the fans' messages the page's socket saw that the archive does not
   * hold yet (Fansly's `dm_live_messages`, incoming, not deleted, not refused by its check), as the archive's would be
   * read. Off by default: a closed shift's numbers read the archive alone.
   */
  liveIncoming?: boolean;
  /** Chats read whatever their messages (a paid fan whose own last message is older than the horizon). */
  extraChats?: ReadonlyArray<{ pageId: number; conv: string }>;
  /** The logins' names, read already. */
  usernames?: ReadonlyMap<number, string> | undefined;
}

/** A chat of the shift, its messages oldest first. */
export interface ShiftChatMessages {
  pageId: number;
  platform: string;
  conv: string;
  /** The person's own messages, by ref. */
  own: string[];
  /** When the last of them was sent, in milliseconds. */
  lastAt: number;
  /**
   * Everything its rows are told by, the first message at the head. Through a tape a message and its report that are the same
   * are the same objects: with every one of these the same (`Object.is`) the rows would say the same.
   */
  toldBy: [first: object, ...unknown[]];
  rows(): ShiftReviewMessageRow[];
}

/** The messages of a shift's chats, by the page and the chat, and the person's reported sends of it. */
export interface ShiftMessages {
  chats: ShiftChatMessages[];
  sends: ShiftReviewSendRow[];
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
export async function listShiftReviewMessages(db: Database, input: ShiftMessagesInput): Promise<ShiftReviewMessageRow[]> {
  return (await readShiftMessages(db, input)).chats.flatMap((chat) => chat.rows());
}

const rowsOf = <Row>(pages: ReadonlyMap<number, TapeStretch<Row>>) => new Map([...pages].map(([pageId, { rows }]) => [pageId, rows]));

/** Around the window a report may be of a message of it: `observed_at` is the client's clock as the page confirmed the send. */
const REPORT_SLACK_MS = 3_600_000;

/**
 * `listShiftReviewMessages`, and the person's reported sends of the shift (`listShiftReviewSends`) told by the same rows:
 * `inSocket` is asked of the ones the archive lacks alone. The pages' rows are read whole and weighed in memory
 * (shift-messages.ts). `tape` — the pages' rows come through a tape over the snapshot `db` (page-tape.ts).
 */
export async function readShiftMessages(db: Database, input: ShiftMessagesInput, tape?: TapeOver): Promise<ShiftMessages> {
  const pageIds = [...new Set(input.pageIds)].sort((a, b) => a - b);
  if (pageIds.length === 0) return { chats: [], sends: [] };
  const [from, to] = [input.from.getTime() * MICROS_PER_MS, input.to.getTime() * MICROS_PER_MS];
  const horizonAt = new Date(input.from.getTime() - input.horizonHours * 3_600_000);
  const reported = { from: new Date(horizonAt.getTime() - REPORT_SLACK_MS), to: new Date(input.to.getTime() + REPORT_SLACK_MS) };
  const unseen = input.deletedUnseenSeconds * 1000 * MICROS_PER_MS;
  const seen = (message: PageMessage) => message.deletedAt === null || message.deletedAt >= message.at + unseen;

  // A page the shift did not work has chats of the shift only where the person sent: with no send of theirs its messages
  // are nobody's question.
  const asked = new Set([...input.workedPageIds, ...(input.extraChats ?? []).map((chat) => chat.pageId)]);
  const read = tape?.({ pageIds, messages: { from: horizonAt, to: input.to }, sends: reported });
  const messagesOn = async (pages: readonly number[]) => (read === undefined
    ? await listPageMessages(db, pages.map((pageId) => ({ pageId, from: horizonAt, to: input.to }))) : rowsOf(await read.messages(pages)));
  const [askedMessages, sendsOf, ownOf] = await inReads(db, [
    () => messagesOn(pageIds.filter((pageId) => asked.has(pageId))),
    async () => (read === undefined ? await listPageSends(db, pageIds.map((pageId) => ({ pageId, ...reported }))) : rowsOf(await read.sends(pageIds))),
    () => listOwnChats(db, pageIds),
  ]);
  const isMine = (send: PageSend) => send.userId === input.userId && send.at >= from && send.at < to;
  const workedWindows = await input.workedWindows;
  const others = pageIds.filter((pageId) => !asked.has(pageId)
    && (workedWindows?.some((one) => one.pageId === pageId) === true || sendsOf.get(pageId)?.some(isMine) === true));
  const messagesOf = new Map([...askedMessages, ...await messagesOn(others)]);
  const pageIdsRead = pageIds.filter((pageId) => asked.has(pageId) || others.includes(pageId));

  // The two sides that are not among each other's rows: the reports of messages sent whose report is of another hour, and
  // of the sends reported the archive's row of another hour, else the socket's copy.
  const archivedOf = new Map(pageIdsRead.map((pageId) => [pageId, new Map(messagesOf.get(pageId)?.map((message) => [message.ref, message]))]));
  const sendOf = new Map(pageIdsRead.map((pageId) => [pageId, new Map(sendsOf.get(pageId)?.map((send) => [send.ref, send]))]));
  const unreported = pageIdsRead.flatMap((pageId) => (messagesOf.get(pageId) ?? [])
    .filter((message) => message.sent && !sendOf.get(pageId)!.has(message.ref))
    .map((message) => ({ pageId, platform: ownOf.get(pageId)?.platform ?? "", ref: message.ref })));
  const unarchived = pageIdsRead.flatMap((pageId) => (sendsOf.get(pageId) ?? [])
    .filter((send) => !archivedOf.get(pageId)!.has(send.ref)).map((send) => ({ pageId, ref: send.ref })));
  const [lateSends, beside, incoming] = await inReads(db, [
    () => listSendsOfMessages(db, unreported),
    () => listMessagesOfSends(db, unarchived),
    async () => (input.liveIncoming === true ? await listIncomingUnarchived(db, { pageIds: pageIdsRead, from: horizonAt, to: input.to }) : new Map<number, PageMessage[]>()),
  ]);

  interface Picked { pageId: number; platform: string; message: PageMessage; send: PageSend | undefined; mass: boolean; unarchived: boolean }
  const pickedChats: Picked[][] = [];
  for (const pageId of pageIdsRead) {
    const own = ownOf.get(pageId);
    if (own === undefined) continue;
    const late = beside.get(pageId);
    const reports = sendOf.get(pageId)!;
    for (const send of lateSends.get(pageId) ?? []) reports.set(send.ref, send);
    for (const message of late?.archived ?? []) archivedOf.get(pageId)!.set(message.ref, message);
    // Archived as well as not: within the window, there to show, in a chat with a fan. A socket's copy of a send does not
    // name its fan, the report does.
    const held = (message: PageMessage, fan: string | null) => message.conv !== null && message.at > horizonAt.getTime() * MICROS_PER_MS && message.at < to
      && (!message.pending || seen(message)) && !own.accounts.has(message.conv) && !own.threads.has(message.conv) && (fan === null || !own.accounts.has(fan));
    const socket = new Set([
      ...(late?.socket ?? []).filter((message) => held(message, reports.get(message.ref)?.fanRef ?? null)),
      ...(incoming.get(pageId) ?? []).filter((message) => held(message, message.fanNativeId)),
    ]);
    const messages = (messagesOf.get(pageId) ?? []).filter((message) => held(message, message.fanNativeId));
    const extra = (late?.archived ?? []).filter((message) => held(message, message.fanNativeId));
    if (extra.length + socket.size > 0) {
      messages.push(...extra, ...socket);
      messages.sort(byMoment);
    }
    const window: PageWindow = { messages, sendOf: reports };
    const worked = workedWindows === undefined
      ? (input.workedPageIds.includes(pageId) ? [{ from, to }] : [])
      : workedWindows.filter((one) => one.pageId === pageId).map((one) => ({ from: one.from.getTime() * MICROS_PER_MS, to: one.to.getTime() * MICROS_PER_MS }));
    const chats = chatsOfShift(window, { userId: input.userId, from, to, worked }, seen);
    for (const extraChat of input.extraChats ?? []) if (extraChat.pageId === pageId) chats.add(extraChat.conv);
    const byChat = new Map<string, PageMessage[]>([...chats].sort(compareRefs).map((conv) => [conv, []]));
    for (const message of messages) byChat.get(message.conv!)?.push(message);
    const mailings = mailingRefs(window, [...byChat.values()].flat(), { minChats: input.burstMinChats, ownWords: input.broadcastOwnWords });
    for (const chat of byChat.values()) {
      if (chat.length > 0) pickedChats.push(chat.map((message) => ({
        pageId, platform: own.platform, message, send: message.sent ? reports.get(message.ref) : undefined, mass: mailings.has(message.ref),
        unarchived: socket.has(message),
      })));
    }
  }
  const picked = pickedChats.flat();
  const isPriced = ({ message, send }: Picked) => message.sent && ((message.priceMills ?? 0) > 0 || send?.priced === true);
  const authors = [...new Set(picked.flatMap(({ send }) => (send === undefined ? [] : [send.userId])))];
  const [bought, usernames] = await inReads(db, [
    () => listBoughtMessages(db, picked.filter(isPriced).map(({ pageId, platform, message }) => ({ pageId, platform, ref: message.ref, conv: message.conv!, at: message.at }))),
    async () => (input.usernames !== undefined && authors.every((id) => input.usernames!.has(id)) ? input.usernames : await listUsernames(db, authors)),
  ]);
  const boughtOf = (one: Picked) => (isPriced(one) ? bought.has(`${one.pageId}:${one.message.ref}`) : null);
  const authorNameOf = ({ send }: Picked) => (send === undefined ? null : usernames.get(send.userId) ?? null);
  const rowOf = (one: Picked): ShiftReviewMessageRow => {
    const { pageId, platform, message, send, mass, unarchived: fromSocket } = one;
    const { sent } = message;
    const authorId = send?.userId ?? null;
    const price = message.priceMills ?? 0;
    const told = input.texts === undefined || input.texts === "all" || (sent && (authorId === null || (input.texts === "mine" && authorId === input.userId)));
    return {
      pageId, platform, conv: message.conv!, ref: message.ref, at: dateOf(message.at), sent,
      // As much as the automated-text rule reads (message-authorship.ts): an automated message is told here by its text.
      text: told ? headOf(message.text, AUTOMATED_TEXT_PREFIX_CHARS) : "",
      priceMills: sent && price > 0 ? price : null,
      tipMills: !sent && (message.tipMills ?? 0) > 0 ? message.tipMills : null,
      media: message.media,
      fanNativeId: message.fanNativeId,
      mass,
      authorId,
      authorName: authorNameOf(one),
      bought: boughtOf(one),
      unarchived: fromSocket,
      deletedAt: message.deletedAt === null ? null : dateOf(message.deletedAt),
      hi: send?.composedWith === "hi",
      // Priced by the sender's extension while the archive names no price (a socket copy, or an archive row without one).
      pricedHint: price <= 0 && send?.priced === true,
      meaningful: message.media > 0 || meaningfulText(message.text),
    };
  };
  const chats = pickedChats.map((chat): ShiftChatMessages => ({
    pageId: chat[0]!.pageId,
    platform: chat[0]!.platform,
    conv: chat[0]!.message.conv!,
    own: chat.filter(({ send }) => send?.userId === input.userId).map(({ message }) => message.ref),
    lastAt: Math.floor(chat.at(-1)!.message.at / MICROS_PER_MS),
    toldBy: [chat[0]!.message, input.texts, input.userId, ...chat.flatMap((one) => [one.message, one.send, one.mass, one.unarchived, authorNameOf(one), boughtOf(one)])],
    rows: () => chat.map(rowOf),
  }));
  const sends = pageIdsRead.flatMap((pageId) => (sendsOf.get(pageId) ?? [])
    .filter(isMine)
    .sort(byMoment)
    .map((send): ShiftReviewSendRow => {
      const message = archivedOf.get(pageId)!.get(send.ref);
      return {
        pageId, platform: ownOf.get(pageId)!.platform, ref: send.ref, conversationRef: send.conv, fanRef: send.fanRef, composedWith: send.composedWith,
        edited: send.edited, observedAt: dateOf(send.at), inArchive: message !== undefined, inSocket: beside.get(pageId)?.inSocket.has(send.ref) ?? false,
        deleted: message !== undefined && message.deletedAt !== null,
      };
    }));
  return { chats, sends };
}

/** Reads of one handle: at once on the pool, one after another on a transaction's one connection. */
async function inReads<T extends readonly unknown[]>(db: Database, reads: readonly [...{ [K in keyof T]: () => Promise<T[K]> }]): Promise<T> {
  if (!isTransactionHandle(db)) return await Promise.all(reads.map((read) => read())) as unknown as T;
  const out: unknown[] = [];
  for (const read of reads) out.push(await read());
  return out as unknown as T;
}

const dateOf = (micros: number) => new Date(Math.floor(micros / MICROS_PER_MS));
/** The first `most` characters, as Postgres' `left` counts them. */
const headOf = (text: string, most: number) => (text.length <= most ? text : [...text].slice(0, most).join(""));

/** What is known of reported sends that are not among the archive's rows read, on one page. */
interface MessagesOfSends {
  /** The ones the archive holds after all: of another hour, or there a moment ago. */
  archived: PageMessage[];
  /** Of the rest, the page's socket's copy, deleted there or not. */
  socket: PageMessage[];
  /** Of the rest, the ones the socket saw at all. */
  inSocket: Set<string>;
}

/** The columns of a socket's message as `messageOf` takes them, `l` its row: it knows no price. */
const socketColumns = (sent: boolean) => sql`l.page_id, l.platform_message_id as ref, l.platform_conversation_id as conv, ${microsSql(sql`l.created_at`)} as at,
  ${sent}::boolean as sent, coalesce(l.message_type, 1) = 2 as mailing, l.content as text, null::text as price, null::text as tip,
  case when jsonb_typeof(l.attachments) = 'array' then jsonb_array_length(l.attachments) else 0 end as media, null::text as files,
  ${sent ? sql`null::text` : sql`l.sender_platform_user_id`} as fan, ${microsSql(sql`l.deleted_at`)} as deleted, false as pending`;

async function listMessagesOfSends(db: Database, sends: ReadonlyArray<{ pageId: number; ref: string }>): Promise<Map<number, MessagesOfSends>> {
  const out = new Map<number, MessagesOfSends>();
  if (sends.length === 0) return out;
  // Each by its primary key; "offset 0" keeps the planner from a hash join over a scan of the whole table.
  const result = await db.execute<MessageRow & { archived: boolean; copy: boolean }>(sql`
    with asked as materialized (
      select s.page_id, s.ref, p.platform
      from unnest(${sql.param(sends.map((send) => String(send.pageId)))}::bigint[], ${sql.param(sends.map((send) => send.ref))}::text[]) as s(page_id, ref)
      join pages p on p.id = s.page_id
    )
    select true as archived, true as copy, a.* from asked s
    cross join lateral (
      select ${ARCHIVED_COLUMNS} from message_archive m where m.account_id = s.page_id and m.platform = s.platform and m.message_ref = s.ref
      offset 0) a
    union all
    select false, l.* from asked s
    cross join lateral (
      select l.is_sent_by_page and l.platform_conversation_id is not null and l.created_at is not null as copy, ${socketColumns(true)}
      from dm_live_messages l where s.platform = 'fansly' and l.page_id = s.page_id and l.platform_message_id = s.ref
      offset 0) l`);
  for (const row of result.rows) {
    const pageId = Number(row.page_id);
    let page = out.get(pageId);
    if (page === undefined) out.set(pageId, page = { archived: [], socket: [], inSocket: new Set() });
    if (row.archived) page.archived.push(messageOf(row));
    else page.inSocket.add(row.ref);
    if (!row.archived && row.copy) page.socket.push(messageOf(row));
  }
  // The archive's copy wins once it is there.
  for (const page of out.values()) {
    const archived = new Set(page.archived.map((message) => message.ref));
    if (archived.size > 0) page.socket = page.socket.filter((message) => !archived.has(message.ref));
  }
  return out;
}

/**
 * A going shift: the fans' messages the pages' sockets saw that the archive does not hold yet. The predicate is the partial
 * index's of 0460 (incoming, with a time); the archive's row, once there, wins by its key.
 */
async function listIncomingUnarchived(db: Database, input: { pageIds: readonly number[]; from: Date; to: Date }): Promise<Map<number, PageMessage[]>> {
  const result = await db.execute<MessageRow>(sql`
    select ${socketColumns(false)}
    from dm_live_messages l
    join pages lp on lp.id = l.page_id and lp.platform = 'fansly'
    where l.page_id = any(${sql.param(input.pageIds.map(String))}::bigint[]) and not l.is_sent_by_page and l.created_at is not null
      and l.created_at > ${input.from.toISOString()}::timestamptz and l.created_at < ${input.to.toISOString()}::timestamptz
      and l.deleted_at is null and l.confirm_outcome is distinct from 'not_found'
      and l.platform_conversation_id is not null
      and not exists (
        select 1 from message_archive m where m.account_id = l.page_id and m.platform = lp.platform and m.message_ref = l.platform_message_id)`);
  const out = new Map<number, PageMessage[]>();
  for (const row of result.rows) {
    const pageId = Number(row.page_id);
    out.set(pageId, [...(out.get(pageId) ?? []), messageOf(row)]);
  }
  return out;
}

/** Which of these priced messages were bought (`ppvBoughtSql`), as `<page id>:<ref>`; `at` in microseconds. */
async function listBoughtMessages(
  db: Database, messages: ReadonlyArray<{ pageId: number; platform: string; ref: string; conv: string; at: number }>,
): Promise<Set<string>> {
  if (messages.length === 0) return new Set();
  const result = await db.execute<{ page_id: string | number; ref: string }>(sql`
    select x.page_id, x.ref
    from (
      select u.page_id, u.platform, u.ref, u.conv, timestamptz 'epoch' + u.at * interval '1 microsecond' as at
      from unnest(${sql.param(messages.map((one) => String(one.pageId)))}::bigint[], ${sql.param(messages.map((one) => one.platform))}::text[],
        ${sql.param(messages.map((one) => one.ref))}::text[], ${sql.param(messages.map((one) => one.conv))}::text[],
        ${sql.param(messages.map((one) => String(one.at)))}::bigint[]) as u(page_id, platform, ref, conv, at)
      offset 0
    ) x
    where ${ppvBoughtSql({ pageId: "x.page_id", platform: "x.platform", ref: "x.ref", conv: "x.conv", at: "x.at" })}`);
  return new Set(result.rows.map((row) => `${row.page_id}:${row.ref}`));
}

async function listUsernames(db: Database, userIds: readonly number[]): Promise<Map<number, string>> {
  if (userIds.length === 0) return new Map();
  const result = await db.execute<{ id: string | number; username: string }>(sql`
    select u.id, u.username from users u where u.id = any(${sql.param(userIds.map(String))}::bigint[])`);
  return new Map(result.rows.map((row) => [Number(row.id), row.username]));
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
 * The texts of every page's automated messages (a welcome after a follow, a renewal): such a message answers nobody.
 * Every page's, as the shift audit does: an OnlyFans page has no rows of its own and sends the Fansly page's welcome.
 */
export async function listAllAutomatedTexts(db: Database): Promise<string[]> {
  const result = await db.execute<{ message_text: string }>(sql`
    select distinct a.message_text from page_automated_messages a where a.parse_ok and a.message_text is not null`);
  return result.rows.map((row) => String(row.message_text));
}

/** The pages by label: id and platform. */
export async function listPagesByLabels(db: Database, labels: "all" | readonly string[]): Promise<Array<{ id: number; label: string; platform: string }>> {
  if (labels.length === 0) return [];
  const result = await db.execute<{ id: string | number; label: string; platform: string }>(sql`
    select id, label, platform from pages ${labels === "all" ? sql`` : sql`where label = any(${sql.param([...labels])}::text[])`}`);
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
    select g.generation_ref, g.feature, g.page_id, g.conversation_ref, g.fan_ref, g.created_at, g.completion, g.draft
    from wb_v_generations g
    where g.user_id = ${input.userId} and g.page_id = any(${sql.param(input.pageIds.map(String))}::bigint[])
      and g.created_at >= ${input.from.toISOString()}::timestamptz and g.created_at < ${input.to.toISOString()}::timestamptz
      and g.feature = any(${sql.param([...input.features])}::text[])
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
 * The generation each sent message came from (`wb_v_sent_generations`), as the extension's acceptance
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
    select distinct on (s.page_id, s.message_ref) s.page_id, s.message_ref as ref, s.generation_ref
    from wb_v_sent_generations s
    where s.received_at >= ${input.from.toISOString()}::timestamptz and s.received_at < ${input.to.toISOString()}::timestamptz
      and s.message_ref = any(${sql.param([...input.refs])}::text[])
    order by s.page_id, s.message_ref, s.id`);
  return new Map(result.rows.map((row) => [`${row.page_id}:${row.ref}`, row.generation_ref]));
}
