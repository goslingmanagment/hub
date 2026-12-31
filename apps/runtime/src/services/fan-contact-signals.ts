import { createHash } from "node:crypto";
import { PULSE_TALK_DAYS, type ContactFragment, type ContactRecord, type DialogueBranch, type PulseChat, type PulseFacts, type PulseTask } from "@agency_hub_core/db";
import type { ContactBranch, ContactEntry, ContactReading, ContactSignal, ContactWork, WbViewer } from "@agency_hub_core/shared";
import { branchAttention, readContext } from "./fan-contact-context.ts";
import { conversationSignals, excerpt, isQuestion, iso, nextExchangeExpiry, toLine } from "./fan-contact-conversation.ts";
import { readDates } from "./fan-contact-dates.ts";
import { readTopics } from "./fan-contact-topics.ts";
import { DAY, ms } from "./fan-pulse-metrics.ts";
import { fanQueuePolicy } from "./fan-queue-rules.ts";

export interface ContactInput {
  fragments: ContactFragment[];
  events: PulseChat["events"];
  task: PulseTask;
  complete: boolean;
  gapReason?: ContactSignal["gapReason"];
  lookback?: ContactFragment[];
  assignment?: PulseChat["assignment"];
  custom: boolean;
  openedAt?: number | null;
  completedAt?: number | null;
  dismissed?: PulseFacts["dismissed"];
  uncertain?: string;
  instructions?: PulseFacts["instructions"];
}

function evidence(signal: ContactSignal, keep: Set<string>) {
  const include = (...refs: (string | undefined)[]) => { for (const ref of refs) if (ref) keep.add(ref); };
  for (const t of [signal.us, signal.fan]) if (t) include(t.last, t.attachment, t.words, t.question, t.firstQuestion, t.greeting);
  for (const item of [signal.asked, signal.exchanges?.example, ...signal.earlier ?? []]) if (item) include(item.ref, item.reply);
  for (const source of [signal.topic, signal.welcome, signal.appreciation, signal.distance, signal.event, signal.request, signal.promise,
    ...signal.dates ?? [], ...signal.related ?? [], ...signal.nuances]) {
    if (source) include(source.ref, source.next, source.context, source.discussed, source.response);
  }
  include(signal.other, signal.fundraiser, signal.task?.ref, signal.prompt?.ref);
}

function fingerprint(facts: unknown) {
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 20);
}

/** Facts of the personal conversation. No money, order in a sales queue or name participates in this reading.
 * Retain only the union of excerpts the indicators actually use. */
export function contactSignals(input: ContactInput, now: number): { signal: ContactSignal; checkBy: number } {
  const all = input.fragments.filter((one) => one[1] <= now).map(toLine);
  const lookback = (input.lookback ?? []).filter((one) => one[1] < now - PULSE_TALK_DAYS * DAY && one[1] >= now - 365 * DAY).map(toLine);
  const lines = all.filter((l) => l.side === "fan" || l.side === "us");
  const keep = new Set<string>();
  const c = { all, lines, events: input.events, now };
  const result = conversationSignals(c, !input.complete, keep);
  if (!input.complete) {
    result.gap = true;
    if (input.gapReason) result.gapReason = input.gapReason;
  }
  if (input.custom) result.order = true;
  if (input.uncertain) result.uncertain = input.uncertain;
  if (input.dismissed) result.dismissed = { at: iso(input.dismissed.at), by: input.dismissed.by };
  const taskRule = input.instructions ? fanQueuePolicy(input.instructions, { ...input.instructions, text: null }).condition : null;
  if (taskRule) result.taskRule = taskRule;
  const task = input.assignment ?? (!input.task.fromChat && input.task.lastTask ? { at: ms(input.task.lastTask), ref: null } : null);
  if (task && task.at <= now && now - task.at <= PULSE_TALK_DAYS * DAY) {
    const seen = all.find((l) => l.ref === task.ref && (l.side === "task" || l.side === "fundraiser"));
    result.task = { at: iso(task.at), ...(seen && { ref: seen.ref }), ...(seen?.side === "task" && isQuestion(seen) && { question: true }) };
  }
  readContext(c, lookback, result);
  readDates(c, lookback, input, result);
  const topicChange = readTopics(c, result);
  evidence(result, keep);
  result.lines = [...lookback, ...all].filter((l) => keep.has(l.ref)).map(excerpt);
  // A new broadcast must not undo the reader's bookmark. An actual change in
  // personal evidence or an assignment does. No sibling details enter this digest.
  const { other: _, lines: shown, ...facts } = result;
  result.signature = fingerprint([
    shown.filter((l) => l.side !== "mass" && l.side !== "auto"), facts,
  ]);
  return { signal: result, checkBy: Math.min(topicChange, nextExchangeExpiry(c)) };
}

export type ContactPeer = ContactBranch & { page: number };
export function branchOf({ page, pageLabel, side, at, outside, words }: DialogueBranch): ContactPeer {
  const attention = branchAttention(side, words);
  return { page, pageLabel, at: iso(at), side, ...(outside && { outside: true }), ...(attention && { attention: true }) };
}

/** Never send even an old editor's name, page, time, note or quote by way of a page outside the reader's grant. */
export function contactForViewer(signal: ContactSignal, entries: readonly ContactRecord[], peers: readonly number[],
  page: number, viewer: Pick<WbViewer, "userId" | "chatPages">, branches?: readonly ContactPeer[]): ContactReading {
  const can = (id: number) => page === id || viewer.chatPages === null || !!viewer.chatPages?.has(id);
  const result: ContactWork = {};
  for (const row of entries) {
    const { revision, at, by, memo, day, line, missing, condition, basis } = row;
    if (row.slot === "holder") {
      const active = !!row.active && !(row.page === page && signal.lines.some((l) => l.side === "us" && ms(l.at) > ms(at)));
      result.holder = can(row.page)
        ? { revision, active, mine: row.holder === viewer.userId, name: row.name ?? null, at, page: row.label }
        : { revision, active, hidden: true };
    } else if (row.slot === "seen" || row.slot === "remind") {
      if (row.author === viewer.userId && row.page === page) {
        if (row.slot === "seen") result.seen = { revision, ...(basis && { basis }) };
        else result.remind = { revision, ...(day && { day }) };
      }
    } else {
      const entry: ContactEntry = { revision, at, by, ...(day && { day }), ...(line && { line }), ...(memo && { memo }), ...(missing && { missing }) };
      if (row.slot === "boundary") {
        if (can(row.page)) result.boundary = { ...entry, ...(condition && { condition }), page: row.label, mine: row.author === viewer.userId };
        else if (condition && row.active !== false) result.restricted = true;
      } else if (row.page === page) result[row.slot] = entry;
    }
  }
  if (!branches) return { ...signal, work: result, ...(peers.some((id) => !can(id)) && { beside: true }) };
  const local = ms(signal.lines.findLast((l) => l.side === "us" || l.side === "fan")?.at);
  const visible: ContactBranch[] = [];
  let hidden = false;
  for (const { page: id, pageLabel, at, side, outside, attention } of branches) {
    if (can(id)) visible.push({ pageLabel, at, side, ...(outside && { outside }), ...(attention && { attention }) });
    else if (ms(at) > local) hidden = true;
  }
  // The reader can lose a page grant after saving a bookmark. No page or time
  // from that page should be recoverable from the saved basis.
  const signature = visible.length ? fingerprint([signal.signature, visible]) : signal.signature;
  return { ...signal, ...(signature && { signature }), work: result, branches: visible, ...(hidden && { beside: true }) };
}

/** The facts needed by a private, source-backed reading. */
export function contactGap(facts: PulseFacts, chat: PulseChat | undefined, now: number): ContactSignal["gapReason"] {
  if (facts.historyPaused) return "paused";
  if (facts.history === "awaited" || ms(facts.head) > Math.max(ms(chat?.last), now - PULSE_TALK_DAYS * DAY)) return "sync";
  if (facts.history !== "complete" || facts.missingTimes.length) return "archive";
  return chat?.partial ? "depth" : undefined;
}
