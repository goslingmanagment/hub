import { shiftReviewMinePpv, type ShiftReviewChat, type ShiftReviewMessage } from "@agency_hub_core/contracts";
import { REPLY_NORM_SECONDS, aiUnedited, isHi, type ChatSummary, type ReviewWait } from "@agency_hub_core/ui/shiftReview";
import type { ChatReason, ReasonKind, ReviewChatRow, ReviewShift } from "./contract.js";

/**
 * «Стоит посмотреть» (spec §4.2 r2, D8): a selection, not 40 % of the shift.
 * Only a strong reason puts a chat there; a weak one keeps it in the other
 * lists («Без ответа», «Долго ждали», «Платные»).
 * Every threshold is here, in one place: the owner sees them, and they are
 * checked on real shifts in phase 3, when Hub answers the reasons itself.
 */
const LOOK = {
  /** A fan's wait is a strong reason from twice the reply norm (10 мин) and at least 20 min. */
  waitSeconds: Math.max(2 * REPLY_NORM_SECONDS, 20 * 60),
  /** Money of the chat in the shift (bought paid messages, tips, sales): from $25. */
  paidMills: 25_000,
  /** «ИИ без правки» is strong when it is every text of the chat, and the chat has at least this many… */
  aiAllMinTexts: 2,
  /** …or when this many of the chatter's texts in a row are the AI's sent as they came. */
  aiRunMin: 3,
  /** The same text sent to at least this many fans of the shift (this one included); one chat of it is enough to read. */
  repeatFans: 3,
  /** At most so many of each kind, the strongest: the longest waits, the most money, the most AI. */
  most: { waited: 4, paid: 3, ai: 3 } as Partial<Record<ReasonKind, number>>,
  /** At most so many chats with reasons; the rest of them stay in the other lists. */
  max: 12,
  /** Ordinary dialogs added for comparison: the owner also sees normal work. */
  samples: 2,
} as const;

/** The order of the selection: what to read first. Lower first. */
const TIER: Record<ReasonKind, number> = {
  unanswered: 0,
  leak: 0,
  waited: 1,
  ai: 2,
  repeat: 2,
  paid: 3,
  sample: 8,
  offer: 9,
  mark: 9,
  note: 9,
};

const at = (message: ShiftReviewMessage) => Date.parse(message.at);

/** The fan's message a wait began with (the wait's `since`), else the fan's first in the shift after it. */
function fanMessageAt(chat: ShiftReviewChat, since: number | null): string | null {
  const fan = chat.messages.filter((message) => message.side === "fan");
  const exact = since === null ? undefined : fan.find((message) => at(message) === since);
  return (exact ?? fan.find((message) => message.inShift && (since === null || at(message) >= since)) ?? fan.find((message) => message.inShift))?.ref ?? null;
}

/** The longest run of the chatter's texts in a row that are the AI's sent as they came. */
function longestRun(texts: readonly ShiftReviewMessage[]): { length: number; first: string | null } {
  let best = { length: 0, first: null as string | null };
  let run = 0;
  let first: string | null = null;
  for (const message of texts) {
    if (aiUnedited(message.mine!)) {
      if (run === 0) first = message.ref;
      run += 1;
      if (run > best.length) best = { length: run, first };
    } else run = 0;
  }
  return best;
}

const words = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * One chat of the shift as a row of the index: its reasons — strong ones
 * first — where each of them is in the conversation, and in which lists it
 * stands. `selectLook` then keeps the strongest of the shift.
 */
export function rowOf(summary: ChatSummary, shift: ReviewShift, waits: readonly ReviewWait[]): ReviewChatRow {
  const { chat } = summary;
  const inShift = chat.messages.filter((message) => message.inShift);
  const personal = inShift.filter((message) => message.mine !== null && !message.mass);
  const texts = personal.filter((message) => message.mine!.origin !== null && !isHi(message.mine!));
  const raw = texts.filter((message) => aiUnedited(message.mine!));
  const run = longestRun(texts);
  // The chatter's own PPVs bought (`shiftReviewMinePpv`, as `summary.ppv` counts them): a mailing's is no one's.
  const bought = inShift.filter((message) => shiftReviewMinePpv(message) && message.bought === true);
  const tips = inShift.filter((message) => message.side === "fan" && Number(message.tipMills ?? 0) > 0);
  // The chat's money is the shift's share as the server settled it (`sales`); a colleague's sale to the fan is said apart.
  const paidMills = summary.heldNetMills;
  const firstWith = (test: (message: ShiftReviewMessage) => boolean) => personal.find(test) ?? null;
  const repeated = personal.reduce<ShiftReviewMessage | null>((best, message) => (message.mine!.repeats > (best?.mine!.repeats ?? 0) ? message : best), null);
  const marks = new Set(personal.flatMap((message) => message.mine!.marks));
  const longest = waits.filter((wait) => wait.his && wait.by !== null).reduce<ReviewWait | null>((best, wait) => (best === null || wait.seconds > best.seconds ? wait : best), null);
  // A fan who went quiet and came back, answered within the norm: the silence explains the long wait.
  const explained = summary.longestWaitAfterReturn !== null && summary.longestWaitAfterReturn <= REPLY_NORM_SECONDS;

  const reasons: ChatReason[] = [];
  const add = (reason: ChatReason) => reasons.push(reason);

  if (summary.unansweredInShift && summary.openWaitSeconds !== null) {
    // Going on: a fan waiting past the norm right now is the reason, a fresh message is not yet. Over: not one who wrote in
    // the last minutes (nothing could be done about it), nor one whose last word needs no answer.
    const look = shift.ongoing ? summary.openWaitSeconds > REPLY_NORM_SECONDS : !summary.unansweredLate && !summary.openNoNeed;
    add({ kind: "unanswered", look, focus: fanMessageAt(chat, summary.openSince), weight: summary.openWaitSeconds });
  }
  if (summary.longestWaitSeconds !== null && summary.longestWaitSeconds > REPLY_NORM_SECONDS) {
    add({
      kind: "waited",
      look: summary.longestWaitSeconds >= LOOK.waitSeconds && !explained,
      focus: fanMessageAt(chat, longest?.since ?? null),
      weight: summary.longestWaitSeconds,
    });
  }
  if (marks.has("leak")) add({ kind: "leak", look: true, focus: firstWith((message) => message.mine!.marks.includes("leak"))?.ref ?? null });
  if (raw.length > 0) {
    const all = raw.length === texts.length && texts.length >= LOOK.aiAllMinTexts;
    const inRow = run.length >= LOOK.aiRunMin;
    add({
      kind: "ai",
      look: all || inRow,
      focus: inRow ? run.first : raw[0]!.ref,
      weight: Math.max(run.length, all ? texts.length : 0),
    });
  }
  if (repeated !== null) {
    const others = repeated.mine!.repeats;
    add({ kind: "repeat", look: others + 1 >= LOOK.repeatFans, focus: repeated.ref, weight: others, group: words(repeated.text) });
  }
  const paid = summary.ppv > 0 || paidMills > 0 || tips.length > 0 || bought.some((message) => Number(message.priceMills ?? 0) > 0);
  if (paid) {
    // A paid message nobody bought is ordinary work: in «Платные», not a reason to look.
    add({
      kind: paidMills > 0 ? "paid" : "offer",
      look: paidMills >= LOOK.paidMills,
      focus: bought[0]?.ref ?? tips[0]?.ref ?? firstWith(shiftReviewMinePpv)?.ref ?? null,
      weight: paidMills,
    });
  }
  for (const mark of ["dash", "cyrillic"] as const) {
    if (marks.has(mark)) add({ kind: "mark", look: false, focus: firstWith((message) => message.mine!.marks.includes(mark))?.ref ?? null });
  }
  // Not wholly the chatter's: such a chat is no ordinary one to compare with.
  if (summary.openIsColleagues || summary.waitingSinceBefore || summary.others.length > 0) add({ kind: "note", look: false, focus: null });

  const waitSeconds = Math.max(summary.longestWaitSeconds ?? -1, summary.unansweredInShift ? summary.openWaitSeconds ?? -1 : -1);
  const row: ReviewChatRow = {
    key: chat.key,
    pageLabel: chat.pageLabel,
    platform: chat.platform,
    fanRef: chat.fanRef,
    fanUsername: chat.fanUsername,
    fanDisplayName: chat.fanDisplayName,
    lifetimeNetMills: chat.fanLifetimeNetMills === null ? null : Number(chat.fanLifetimeNetMills),
    shiftNetMills: paidMills,
    splits: summary.splits,
    othersNetMills: summary.others.reduce((sum, one) => sum + one.netMills, 0),
    kind: summary.kind,
    mine: summary.mine,
    fan: summary.fan,
    lastTenMinutes: summary.unansweredLate,
    silentFromPrevious: summary.waitingSinceBefore,
    needsNoAnswer: summary.openNoNeed,
    colleagues: summary.colleagues,
    firstAt: summary.first,
    reasons,
    in: {
      look: false,
      unanswered: summary.unansweredInShift,
      // Long waits answered in the shift and those still open at its end: both waited past the norm.
      waited: waitSeconds > REPLY_NORM_SECONDS,
      paid,
    },
    tier: 9,
  };
  settle(row);
  return row;
}

/** The row's place in the selection after its reasons changed: in or out, its rank, the strong reasons first. */
function settle(row: ReviewChatRow): void {
  row.reasons.sort((a, b) => Number(b.look) - Number(a.look) || TIER[a.kind] - TIER[b.kind]);
  const strong = row.reasons.filter((reason) => reason.look);
  row.in.look = strong.length > 0;
  row.tier = strong.length > 0 ? Math.min(...strong.map((reason) => TIER[reason.kind])) : 9;
}

/** The strongest first: by rank, then by the weight of the reason that gave the rank. */
function strength(a: ReviewChatRow, b: ReviewChatRow): number {
  const weight = (row: ReviewChatRow) => Math.max(0, ...row.reasons.filter((reason) => reason.look && TIER[reason.kind] === row.tier).map((reason) => reason.weight ?? 0));
  return a.tier - b.tier || weight(b) - weight(a) || (a.firstAt ?? Number.MAX_SAFE_INTEGER) - (b.firstAt ?? Number.MAX_SAFE_INTEGER);
}

/**
 * The selection in its reading order: the chats the chatter wrote in first — a chat
 * with a colleague's words only is not where reading this chatter's work
 * starts — then the strongest; the two ordinary dialogs for comparison always
 * last, after the colleagues' chats (M3).
 */
export function lookOrder(rows: readonly ReviewChatRow[]): ReviewChatRow[] {
  const sample = (row: ReviewChatRow) => Number(row.tier === TIER.sample);
  return rows.filter((row) => row.in.look).sort((a, b) => sample(a) - sample(b) || Number(b.mine > 0) - Number(a.mine > 0) || strength(a, b));
}

/**
 * The shift's selection (D8): one chat per text sent to many fans; at most
 * `LOOK.most` of a kind, the strongest; at most `LOOK.max` chats; then two
 * ordinary dialogs, the same two every time this shift opens. A reason left
 * out stays with its chat as a weak one.
 */
export function selectLook(rows: ReviewChatRow[], seed: string): void {
  const byTime = [...rows].sort((a, b) => (a.firstAt ?? Number.MAX_SAFE_INTEGER) - (b.firstAt ?? Number.MAX_SAFE_INTEGER));
  const texts = new Set<string>();
  for (const row of byTime) {
    for (const reason of row.reasons) {
      if (reason.kind !== "repeat" || !reason.look || reason.group === undefined) continue;
      if (texts.has(reason.group)) reason.look = false;
      else texts.add(reason.group);
    }
  }
  for (const [kind, most] of Object.entries(LOOK.most) as Array<[ReasonKind, number]>) {
    rows.flatMap((row) => row.reasons.filter((reason) => reason.kind === kind && reason.look))
      .sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))
      .slice(most)
      .forEach((reason) => {
        reason.look = false;
      });
  }
  for (const row of rows) settle(row);
  rows.filter((row) => row.in.look).sort(strength).slice(LOOK.max).forEach((row) => {
    for (const reason of row.reasons) reason.look = false;
    settle(row);
  });

  const hash = (text: string) => {
    let value = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      value ^= text.charCodeAt(index);
      value = Math.imul(value, 16777619);
    }
    return value >>> 0;
  };
  const ordinary = rows.filter((row) => row.kind === "dialog" && !row.in.look && row.mine > 0)
    .sort((a, b) => Number(a.reasons.length > 0) - Number(b.reasons.length > 0) || hash(`${seed}|${a.key}`) - hash(`${seed}|${b.key}`))
    .slice(0, LOOK.samples);
  for (const row of ordinary) {
    row.in.look = true;
    row.tier = TIER.sample;
    row.reasons.push({ kind: "sample", look: false, focus: null });
  }
}
