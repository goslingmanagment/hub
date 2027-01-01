import {
  contactAuthors, contactEntries, contactLookback, dialogueBranches, type ContactFragment, type ContactRecord,
  pulseBusyPagesAt, pulseChatAt, pulseChatsOfHours, pulseContactsAt, pulseFacts, pulseHandAt, pulseHands, pulseHeldLines, pulseKeysOf, pulseLastLines, pulseLinkFans, pulseMemberAt,
  pulseMembers, pulseOperationAt, pulsePostFans, pulseQueued, pulseStandingKeys, pulseTails, pulseTaskAt, pulseTasks, pulseThreadFans, pulseWrittenBy,
  PULSE_TALK_DAYS, readDmLiveAhead,
  type PulseAccount, type PulseChat, type PulseFacts, type PulseMember, type PulseRead, type PulseTask, type PulseTouched, type WbMark,
} from "@agency_hub_core/db";
import { FAN_PULSE_QUEUES, meaningfulAlias, millsToNumber, probeDue, pulsePreviewText, pulseQueuesOf, type ContactSignal, type WbPulseDoc, type WbPulseLine } from "@agency_hub_core/shared";

import { branchOf, contactForViewer, contactGap, contactSignals, type ContactPeer } from "../../services/fan-contact-signals.ts";
import { peerWeekBounds, pulseShare, type PulseShare } from "../../services/fan-pulse-calibration.ts";
import { DAY, HOUR, midnightOf } from "../../services/fan-pulse-metrics.ts";
import { readTalks } from "../../services/fan-pulse-read.ts";
import { contactTries, type ContactTry } from "../../services/fan-pulse-report.ts";
import { isPulseFan, pulseReading, type PulseScored } from "../../services/fan-pulse-rules.ts";
import type { WbComputed, WbKind, WbTableInput } from "../kind.ts";
import { byPage } from "../page-keys.ts";
import { answersFor, forReader, mapReaders, type PulseReaders } from "../pulse-readers.ts";
import type { WbRead } from "../read.ts";
import { modelBursts, otherMessageMarks } from "./burst.ts";

/** What the page's figures are made of (pulsePage.ts). It never goes out with the fan. */
export interface PulseTally {
  gross: number;
  ref: string;
  legacy: boolean;
  service: boolean;
  award: boolean;
  chat: boolean;
  seen: boolean;
  /** The queues they are in, bits in the order of FAN_PULSE_QUEUES. */
  queues: PulseReaders<number>;
  /** Their part of the page's calibration, as of the last Moscow midnight, and the weeks they were active on other pages. */
  share: PulseShare | null;
  /** The team's words to them after a silence, as of the same midnight; null — the chat is not known well enough. */
  contacts: ContactTry[] | null;
  peerWeeks: PulseFacts["peerWeeks"];
}

type Fan = Omit<WbPulseDoc, "last" | "tail">;
export interface PulseStored {
  /** The fan for whoever nothing of it is about; null — no fan of the list, only a place in the standings. */
  fan: WbPulseDoc | null;
  /** What is different for the reader. */
  patch: PulseReaders<Partial<Fan>>;
  tally: PulseTally;
  reading?: { signal: ContactSignal; entries: ContactRecord[]; peers?: number[]; branches?: ContactPeer[] };
}

const touching = (table: string, what: (mark: WbMark) => Omit<PulseTouched, "page"> | null): WbTableInput => ({
  table,
  keysOf: (marks, db) => pulseKeysOf(db, marks.flatMap((mark) => {
    const one = mark.pageId === null ? null : what(mark);
    return one === null ? [] : [{ page: mark.pageId!, ...one }];
  })),
});
const byFan = (table: string) => touching(table, ({ ref }) => (ref === null ? null : { fan: Number(ref) }));
const byRef = (table: string) => touching(table, ({ ref }) => (ref === null ? null : { ref }));
const byChat = (table: string) => touching(table, ({ ref }) => (ref === null ? null : { conversation: ref }));
const idsOf = (marks: readonly WbMark[]) => marks.flatMap((mark) => mark.rowId ?? []);
const byThread = (table: string): WbTableInput => ({ table, keysOf: async (marks, db) => pulseKeysOf(db, await pulseThreadFans(db, idsOf(marks))) });

/**
 * The fans of «Пульс», a row a fan of a page: who they are, what is known of their chat, what the rule decided
 * (services/fan-pulse-rules.ts), the chat's last line and, in a word, its end: an open chat is read again by it. A message
 * leads to the one row of its chat, and to the same fan's on the model's other pages.
 *
 * A Fansly message is there from the socket on, before the archive has it; an OnlyFans one comes with the archive.
 */
export const pulseKind: WbKind<PulseStored, null> = {
  kind: "pulse",
  lane: "chat",
  stage: 2,
  schema: 9,
  inputs: [
    byChat("message_archive"),
    {
      table: "dm_live_messages",
      keysOf: async (marks, db) => {
        const unknown = marks.filter((mark) => mark.ref === null || mark.at === null);
        const affected = [...marks, ...await otherMessageMarks(db, unknown)];
        return pulseKeysOf(db, affected.flatMap(({ pageId, ref }) =>
          pageId === null || ref === null ? [] : [{ page: pageId, conversation: ref }]));
      },
    },
    byFan("page_dm_threads"), byFan("transactions"), byFan("page_fans"), byFan("online_attempts"),
    byFan("fan_contact_entries"), byFan("fan_pulse_dates"), byFan("fan_pulse_reviews"), byFan("fan_queue_items"), byFan("custom_orders"), byFan("payment_reversals"),
    byRef("client_send_attributions"), byRef("client_send_custody"), byRef("client_fan_leases"), byRef("client_outreach_fans"),
    byThread("fansly_dm_head_debt"), byThread("page_dm_thread_unavailability"), byThread("page_dm_message_sync_health"),
    { table: "fans", keysOf: (marks, db) => pulseStandingKeys(db, { fans: idsOf(marks) }) },
    {
      // A page's own avatar is none of theirs, and no fan named here must never read as every fan there is.
      table: "avatars",
      keysOf: async (marks, db) => {
        const fans = marks.flatMap((mark) => (mark.ref === null ? [] : [Number(mark.ref)]));
        return fans.length === 0 ? [] : pulseStandingKeys(db, { fans });
      },
    },
    // Keep the key of a deleted row too. Sibling dialogues show whether it has its own row.
    {
      table: "fan_spend_lifetime",
      keysOf: async (marks, db) => [...new Set([...marks.map((mark) => `${mark.pageId}:${mark.ref}`),
        ...await pulseKeysOf(db, marks.flatMap(({ pageId, ref }) =>
          pageId !== null && ref !== null ? [{ page: pageId, fan: Number(ref) }] : []))])],
    },
    // Another page's number says who is a page of the agency, its being in work who is talked to elsewhere.
    { table: "pages", keysOf: (_marks, db) => pulseStandingKeys(db) },
    { table: "page_automated_messages", keysOf: (marks, db) => pulseStandingKeys(db, { besidePages: marks.flatMap((mark) => mark.pageId ?? []) }) },
    byChat("ofapi_message_coverage"),
    { view: "wb_v_message_watermark" },
    { table: "fan_queues", keysOf: async (marks, db) => pulseKeysOf(db, await pulseQueued(db, idsOf(marks))) },
    { table: "source_fan_holds", keysOf: async (marks, db) => pulseKeysOf(db, await pulseLinkFans(db, idsOf(marks))) },
    {
      // Walked whole many times a day; a hold is all the row reads through it, and a deleted line took its hold along.
      table: "page_link_fans",
      keysOf: async (marks, db) => {
        const held = new Set(await pulseHeldLines(db, idsOf(marks)));
        return pulseKeysOf(db, marks.flatMap(({ op, rowId, pageId, ref }) =>
          ((op === "D" || held.has(rowId!)) && pageId !== null && ref !== null ? [{ page: pageId, fan: Number(ref) }] : [])));
      },
    },
    touching("creator_post_tips", ({ ref2 }) => (ref2 === null ? null : { ref: ref2 })),
    {
      // Only a goal affects the fan. Changing or removing one marks the old scope as well as the new one.
      table: "creator_posts",
      keysOf: async (marks, db) => pulseKeysOf(db, await pulsePostFans(db, marks.flatMap(({ pageId, ref, ref2 }) =>
        pageId === null || ref === null || ref2 === null ? [] : [{ page: pageId, post: ref }]))),
    },
    { table: "people", keysOf: async (marks, db) => pulseKeysOf(db, [
      ...await pulseWrittenBy(db, { persons: idsOf(marks), logins: [] }), ...await contactAuthors(db, { persons: idsOf(marks) }),
    ]) },
    ...["person_working_pages", "team_roles", "user_page_assignments", "users"].map((table): WbTableInput => ({
      table, keysOf: async (marks, db) => pulseKeysOf(db, await contactAuthors(db, {
        persons: idsOf(marks), logins: marks.flatMap((m) => m.userId ?? []),
      })),
    })),
    {
      table: "person_logins",
      keysOf: async (marks, db) => {
        const who = { persons: idsOf(marks), logins: marks.flatMap((mark) => mark.userId ?? []) };
        return pulseKeysOf(db, [...await pulseWrittenBy(db, who), ...await contactAuthors(db, who)]);
      },
    },
    {
      rows: "burst",
      keysOf: async (changes, db) => pulseKeysOf(db, await pulseChatsOfHours(db,
        [...byPage(changes.map((change) => change.key))].flatMap(([page, hours]) => hours.map((hour) => ({ page, hour }))))),
    },
  ],
  async compute(db, keys, now) {
    const rows: WbComputed<PulseStored, null>[] = [];
    for (const [page, fans] of byPage(keys)) rows.push(...await rowsOfPage(db, page, fans, now));
    return rows;
  },
  allKeys: (db) => pulseStandingKeys(db),
  forViewer: ({ doc, pageId }, viewer) => ({
    ...doc.fan, ...forReader(doc.patch, pageId!, viewer),
    ...(doc.reading && { reading: contactForViewer(doc.reading.signal, doc.reading.entries, doc.reading.peers ?? [], pageId!, viewer, doc.reading.branches) }),
  }),
};

async function rowsOfPage(db: WbRead, page: number, fans: readonly number[], now: Date): Promise<WbComputed<PulseStored, null>[]> {
  const read: PulseRead = { asOf: now };
  const members = await pulseMembers(db, page, read, fans);
  const spenders = members.filter(isPulseFan);
  const mailings = spenders.length === 0 ? [] : await modelBursts(db, page);
  const peers = mailings.filter((one) => one.page !== page && one.hour * 1000 + HOUR > now.getTime() - PULSE_TALK_DAYS * DAY);
  const facts = new Map((await pulseFacts(db, page, read, {
    weeks: peerWeekBounds(midnightOf(now.getTime())), members: spenders.map((m) => m.member),
    bursts: peers,
  })).map((one) => [one.member, one]));
  const chats = spenders.flatMap(({ member, ref, legacy }) => {
    const conversation = facts.get(member)?.conversation ?? null;
    return conversation === null ? [] : [{ member, ref, legacy, conversation }];
  });
  // OnlyFans has no socket's messages of its own: the archive is the first to know.
  if (spenders[0]?.platform === "fansly") read.live = await readDmLiveAhead(db, page, { conversations: chats.map((chat) => chat.conversation) });
  const bursts = mailings.filter((one) => one.page === page);
  const complete = new Set([...facts.values()].flatMap((f) =>
    f.conversation && f.history === "complete" && !f.historyPaused ? [f.conversation] : []));
  const { talks, older, olderOut, extended } = await readTalks(db, page, chats.filter((chat) => !chat.legacy).map((chat) => chat.conversation), bursts, read, complete, "dialogues");
  const lookback = new Map<string, ContactFragment[]>();
  const active = talks.filter((t) => (extended.get(t.conversation) ?? t).events.some((e) => e[1] === "in"));
  for (const { conversation, fragment } of await contactLookback(db, page, active.map((t) => t.conversation), read)) {
    lookback.set(conversation, [...lookback.get(conversation) ?? [], fragment]);
  }
  const branches = new Map<number, ContactPeer[]>();
  for (const b of await dialogueBranches(db, page, chats.map((c) => c.member), peers, read)) {
    branches.set(b.member, [...branches.get(b.member) ?? [], branchOf(b)]);
  }
  const tasks = new Map((await pulseTasks(db, page, spenders.map(({ member }) => ({ member, conversation: facts.get(member)?.conversation ?? null })), read))
    .map(({ member, ...task }) => [member, task]));
  const platform = spenders[0]?.platform ?? "";
  const lines = new Map((await pulseLastLines(db, page, platform, chats, bursts, read)).map((line) => [line.member, line]));
  const tails = new Map((await pulseTails(db, page, platform, chats, read)).map(({ member, tail }) => [member, tail]));

  const entries = new Map<number, ContactRecord[]>();
  for (const e of await contactEntries(db, page, chats, read)) entries.set(e.member, [...entries.get(e.member) ?? [], e]);
  const fragments = new Map<string, ContactFragment[]>();
  for (const { conversation, fragment } of older) if (fragment) fragments.set(conversation, [fragment]);
  for (const sent of olderOut) fragments.set(sent.conversation, [...fragments.get(sent.conversation) ?? [], ...sent.fragments]);
  const gone = new Set(read.live?.gone);
  const talkOf = new Map(talks.map((talk) => [talk.conversation, talk]));
  const olderOf = new Map(older.map((one) => [one.conversation, new Date(one.at)]));
  const olderOutOf = new Map(olderOut.map((one) => [one.conversation, one]));
  const readings = spenders.flatMap((member) => {
    const known = facts.get(member.member);
    if (known === undefined) return [];
    const line = lines.get(member.member);
    const prior = (fragments.get(known.conversation ?? "") ?? []).filter((fragment) => !gone.has(fragment[0]));
    // In a dormant chat even the last mailing can predate the normal history window.
    // The preview has its original reference and kind. It must not replace either personal turn.
    if (line && new Date(line.at).getTime() < now.getTime() - PULSE_TALK_DAYS * DAY &&
      !gone.has(line.ref) && !prior.some(([ref]) => ref === line.ref)) {
      const side = line.activity ?? line.kind;
      if (side === "mass" || side === "auto" || side === "task" || side === "fundraiser") {
        prior.push([line.ref, new Date(line.at).getTime(), side, line.sender, line.text, line.media, null]);
      }
    }
    return [{
      member, facts: known, task: tasks.get(member.member) ?? { lastTask: null, confirmation: null, similarPostAt: null },
      chat: known.conversation === null ? undefined : talkOf.get(known.conversation),
      olderIn: known.conversation === null ? null : olderOf.get(known.conversation) ?? null,
      olderOut: known.conversation === null ? null : olderOutOf.get(known.conversation) ?? null,
      last: line === undefined ? null
        : { at: new Date(line.at).toISOString(), kind: line.kind, sender: line.sender, media: line.media, text: pulsePreviewText(line.text) },
      tail: tails.get(member.member),
      evidence: {
        older: prior,
        lookback: lookback.get(known.conversation ?? "") ?? [],
        extended: extended.get(known.conversation ?? ""),
        branches: branches.get(member.member) ?? [],
        entries: entries.get(member.member) ?? [],
      },
    }];
  });
  const senders = new Map(readings.map((one) => [one.member.member, loginsOf(one, now.getTime())]));
  const hands = await pulseHands(db, [...new Set([...senders.values()].flat())]);
  const live = new Set(read.live?.lines.map((message) => message.ref));
  return [
    ...members.filter((m) => !isPulseFan(m)).map((m) => placeOnly(page, m, now)),
    ...readings.map((one) => {
      const own = new Set(senders.get(one.member.member));
      return fanRowOf(page, one, { hands: hands.filter((logins) => logins.some((login) => own.has(login))), live }, now);
    }),
  ];
}

/** The archive takes in what a chat was proven by in a minute; its mark of how far it is moves with every message. */
const PROOF_WAIT = 60_000;

/** What was read of a fan. */
export interface FanReading {
  member: PulseMember;
  facts: PulseFacts;
  task: PulseTask;
  chat: PulseChat | undefined;
  /** The fan's last message before the chat's tail, when there is none in it; and the team's. */
  olderIn: Date | null;
  olderOut: { at: Date | string; author: string | null } | null;
  last: WbPulseLine | null;
  tail: string | undefined;
  evidence?: {
    older: ContactFragment[]; entries: ContactRecord[]; lookback: ContactFragment[]; extended: PulseChat | undefined; branches: ContactPeer[];
  };
}

const NOBODY = { logins: new Set<number>(), elsewhere: false, otherContact: null };

/** Whoever a reader may be to find something of their own here: the senders the rule tells apart, and the task's hands. */
function loginsOf({ chat, facts: { queue } }: FanReading, now: number): number[] {
  const said = chat?.events.filter((event) => event[1] !== "bulk") ?? [];
  const senders = said.filter((event, i) => i >= said.length - 20 || event[0] > now - 30 * DAY).flatMap((event) => event[9] ?? []);
  return [...new Set([...senders, ...[queue?.lease, queue?.assignee].flatMap((hand) => hand?.login ?? [])])];
}

/** The people who may find something of their own here, by their logins, and the socket's messages ahead of the archive. */
interface FanSurroundings { hands: readonly number[][]; live: ReadonlySet<string> }

const accountAt = (one: FanReading, t: number, talk: PulseChat | null, live: ReadonlySet<string>): PulseAccount => ({
  ...pulseMemberAt(one.member, t), ...pulseOperationAt(one.facts, t, NOBODY, live), ...pulseTaskAt(one.task, t),
  ...(one.member.legacy ? { olderIn: null, olderOut: null } : { olderIn: olderInAt(one, talk), olderOut: olderOutAt(one, talk) }),
});

/** What the rule says of the fan at `t`, a moment not before the reading, to everyone it may differ for. */
export function fanAnswersAt(one: FanReading, { hands, live }: FanSurroundings, t: number) {
  const { facts, chat } = one;
  const talk = chat === undefined ? null : pulseChatAt(chat, t);
  const account = accountAt(one, t, talk, live);
  const reading = pulseReading(account, talk ?? undefined, t);
  const { hand } = pulseHandAt(facts, t);
  const contacts = pulseContactsAt(facts, t);
  const answers = answersFor(hands, { busy: pulseBusyPagesAt(facts, t), contacts: contacts.map(({ page }) => page) }, ({ elsewhere, contact, logins }) =>
    withoutClock(reading({
      elsewhere, otherContact: contacts.find(({ page }) => page === contact)?.contact ?? null,
      mine: hand !== null && logins.includes(hand.login), own: new Set(logins),
    })));
  return {
    // What the rule may be silent of: until this moment the page's calibration left the chat out (`pulseShare`).
    whole: !account.incomplete && account.history === "complete",
    fan: answers.base,
    patch: mapReaders(answers, (fan) => difference(answers.base, fan)),
    queues: mapReaders(answers, (fan) => pulseQueuesOf(fan, t).reduce((bits, queue) => bits | (1 << FAN_PULSE_QUEUES.indexOf(queue)), 0)),
  };
}

export function fanRowOf(page: number, one: FanReading, around: FanSurroundings, now: Date): WbComputed<PulseStored, null> {
  const { member, facts, chat, last, tail } = one;
  const { fan, patch, queues } = fanAnswersAt(one, around, now.getTime());
  const midnight = midnightOf(now.getTime());
  const account = accountAt(one, now.getTime(), chat ?? null, around.live);
  // Both the review deadline and the end of a live conversation can depend on the viewer's other pages.
  const variants = [fan, ...[patch, ...(patch.beside?.answers ?? [])].flatMap(({ base, own }) =>
    [base, ...own.map(({ value }) => value)])];
  const contacts = [fan.lastIn, fan.lastOut, ...variants.map((v) => v.otherContact?.at)];
  const readable = fan.account === "seen" && fan.hasChat && facts.visible && !facts.unavailable && (!fan.access || fan.access.issue === "permission");
  const dialogue = one.evidence?.extended ?? chat;
  const gap = contactGap(facts, dialogue, now.getTime());
  let reading: PulseStored["reading"];
  let checkBy = midnight + DAY;
  if (readable && one.evidence) {
    const contact = contactSignals({
      fragments: [...one.evidence.older, ...dialogue?.fragments ?? []].sort((a, b) => a[1] - b[1]),
      events: dialogue?.events ?? [], task: one.task, complete: !gap, ...(gap && { gapReason: gap }),
      assignment: dialogue?.assignment ?? null, lookback: one.evidence.lookback, openedAt: facts.delivery?.openedAt ?? null,
      custom: facts.delivery?.open ?? facts.custom, completedAt: facts.delivery?.completedAt ?? null,
      dismissed: facts.dismissed,
      instructions: facts.instructions, ...(facts.uncertainAt && { uncertain: new Date(facts.uncertainAt).toISOString() }),
    }, now.getTime());
    reading = { signal: contact.signal, entries: one.evidence.entries, branches: one.evidence.branches };
    // This reading lives outside fanAnswersAt, so cap the probe at its own next change.
    checkBy = Math.min(checkBy, contact.checkBy);
  }
  return {
    key: `${page}:${member.member}`, pageId: page, userId: null, day: null,
    doc: {
      // A page that does not see the account does not show its face either (`page_fans.account_probe_*`).
      fan: {
        ...fan, alias: meaningfulAlias(facts.alias) ?? undefined,
        ...(member.avatar != null && fan.account === "seen" && { avatar: member.avatar }), last, tail,
      }, patch, ...(reading && { reading }),
      tally: {
        ...placeOf(member), chat: fan.hasChat, seen: fan.account === "seen", queues,
        share: pulseShare(account, chat, midnight), contacts: contactTries(account, chat, fan, midnight), peerWeeks: facts.peerWeeks,
      },
    },
    ownerDoc: null,
    audience: { chatPages: [page] },
    dueAt: probeDue((moment) => fanAnswersAt(one, around, moment.getTime()), now, checkBy - now.getTime(), [
      ...variants.map((v) => v.nextCheck ? Date.parse(v.nextCheck) : null),
      ...contacts.map((at) => at ? Date.parse(at) + DAY : null),
      facts.queue?.leaseUntil, facts.queue?.timing?.deferred, facts.queue?.timing?.end,
      facts.leasedUntil, facts.heldUntil, facts.quarantinedUntil, facts.history === "awaited" ? now.getTime() + PROOF_WAIT : null,
    ].map((until) => (until == null ? null : new Date(until))), 3 * HOUR),
  };
}

/** The fan's last message before what is left of the chat's tail: a day later the tail itself may have lost it. */
function olderInAt({ chat, olderIn }: FanReading, talk: PulseChat | null): Date | null {
  if (talk?.events.some((event) => event[1] === "in")) return null;
  const said = chat?.events.findLast((event) => event[1] === "in");
  return said === undefined ? olderIn : new Date(said[0]);
}

/** Keep the last confirmed send before the remaining tail as it rolls forward,
 * including when a later send is still in the tail. */
function olderOutAt({ chat, olderOut }: FanReading, talk: PulseChat | null): FanReading["olderOut"] {
  const start = talk?.events[0]?.[0] ?? Infinity;
  if (!chat?.events.length || chat.events[0]![0] >= start) return olderOut;
  const said = chat.events.findLast((event) => event[0] < start && event[1] === "out" && !event[5]);
  return said === undefined ? olderOut : { at: new Date(said[0]), author: said[2] };
}

const withoutClock = ({ rank: _, seenAt: __, contact, otherContact, ...fan }: PulseScored): Fan =>
  ({ ...fan, contact: contact ?? null, otherContact: otherContact ?? null });

function difference(from: Fan, to: Fan): Partial<Fan> {
  return Object.fromEntries(Object.entries(to).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(from[field as keyof Fan])));
}

const placeOf = ({ gross, ref, legacy, service, award }: PulseMember) => ({ gross: millsToNumber(gross), ref, legacy, service, award });

/** The agency's own page, a winner of prizes, somebody who paid nothing: they hold a place, and nobody sees them. */
function placeOnly(page: number, member: PulseMember, now: Date): WbComputed<PulseStored, null> {
  return {
    key: `${page}:${member.member}`, pageId: page, userId: null, day: null,
    doc: {
      fan: null, patch: { base: {}, own: [], beside: null },
      tally: { ...placeOf(member), chat: false, seen: false, queues: { base: 0, own: [], beside: null }, share: null, contacts: null, peerWeeks: [] },
    },
    ownerDoc: null, audience: {}, dueAt: new Date(midnightOf(now.getTime()) + DAY),
  };
}
