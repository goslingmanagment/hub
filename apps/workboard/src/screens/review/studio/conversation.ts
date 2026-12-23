import { shiftReviewMedian } from "@agency_hub_core/contracts";
import type { Pulse, Tab } from "./types.js";
import type { Range } from "./types.js";

export type NoteKind = "unanswered" | "sample" | "waited" | "leak" | "paid" | "offer" | "repeat" | "ai" | "mark";
export type Utterance = {
  ref: string;
  at: number;
  side: "fan" | "me" | "other" | "none" | "auto";
  text: string;
  before?: boolean | undefined;
  media?: number | undefined;
  price?: number | null | undefined;
  bought?: boolean | undefined;
  tip?: number | undefined;
  unseen?: boolean | undefined;
  deleted?: boolean | undefined;
  mass?: boolean | undefined;
  unarchived?: boolean | undefined;
  mine?: boolean | undefined;
  hi?: boolean | undefined;
  raw?: boolean | undefined;
  abandoned?: boolean | undefined;
  twice?: boolean | undefined;
  after?: boolean | undefined;
  button?: number | undefined;
  expanded?: boolean | undefined;
  share?: number | undefined;
  edited?: boolean | null | undefined;
  origin?: "own" | "ai" | "fix" | null | undefined;
  marks?: string[] | undefined;
  repeats?: number | undefined;
  copied?: boolean | undefined;
  part?: number | undefined;
  ping?: boolean | undefined;
  reply?: number | undefined;
  tail?: boolean | undefined;
};
export type Wait = {
  from: number;
  since: number;
  to: number;
  by: "me" | "other" | "none" | null;
  seconds: number;
  his: boolean;
  inherited: boolean;
  fanWrote: boolean;
  back?: number | undefined;
};
export type Thread = {
  key: string;
  name: string | null;
  username: string | null;
  id: number;
  page: string;
  platform: string;
  kind: "dialog" | "touch" | "colleague" | "waiting";
  look: number;
  unanswered: boolean;
  late: boolean;
  noNeed: boolean;
  silent: boolean;
  waited: boolean;
  paid: boolean;
  net: number;
  waits: Wait[];
  reasons: { kind: NoteKind; strong: boolean; focus: number | null }[];
  messages: Utterance[];
  payments: { at: number; net: number; kind: string; sentAt: number | null; source?: string }[];
};
export type Conversations = {
  id: number;
  start: number;
  end: number;
  threads: Thread[];
  policy?: {
    breaks: {
      from: number;
      to: number;
      kind: "away" | "rest" | "away_excess";
      minutes: number;
      overrunMinutes: number;
      awayIndex: number | null;
    }[];
    restMinutes: number;
    restOverrunMinutes: number;
    awayCount: number;
    awayExcessCount: number;
    awayMinutes: number;
    preliminary: boolean;
  } | null;
  lastBeat?: number | undefined;
  lastInput?: number | undefined;
  pages?: { label: string; all: boolean; from: number | null; to: number | null }[] | undefined;
};
export type Moment = { thread: Thread; ix: number; m: Utterance };
export const filters = [
  "all",
  "look",
  "median",
  "pace",
  "queue",
  "unanswered",
  "waited",
  "paid",
  "raw",
  "saved",
  "repeat",
  "handover",
  "abandoned",
] as const;
export type Filter = (typeof filters)[number];
export type Selection = {
  span: Range;
  show: Filter;
  chat?: number | undefined;
  msg?: number | undefined;
  page?: number | undefined;
  during?: [number, number] | undefined;
  part?: Part | undefined;
  feed?: boolean | undefined;
  bin?: number | undefined;
};
export const empty: Selection = { span: null, show: "all" };
export const minute = 60000;
export const bounds = (p: Pulse, span: Range) => ({
  from: span ? p.start + span[0] * minute : p.start,
  to: span ? Math.min(p.end, p.start + span[1] * minute) : p.end,
});
export const minuteOf = (p: Pulse, at: number) =>
  Math.max(0, Math.min(p.points.length - 1, Math.floor((at - p.start) / minute)));
export const spanOf = (p: Pulse, from: number, to: number): [number, number] => [minuteOf(p, from), minuteOf(p, to) + 1];
export const inTime = (at: number, from: number, to: number, end: number) =>
  at >= from && (at < to || (to === end && at === end));
export const inQueue = (w: Wait) => w.his && (!w.inherited || w.fanWrote);
export const isReply = (m: Utterance): m is Utterance & { reply: number } =>
  m.reply != null && !m.tail && !m.before && !m.mass && !m.unseen && !!m.mine;
export const isSend = (m: Utterance) => m.mine && !m.hi && !m.mass && !m.unseen && !m.before;
export const isOffer = (m: Utterance) => m.mine && !m.mass && !m.unseen && m.price !== undefined;
export const thresholds = [30, 60, 120, 300, 600, 1200, Infinity];
export const bucketOf = (n: number) => thresholds.findIndex((x) => n <= x);
export const binNames = ["До 30 с", "30–60 с", "1–2 мин", "2–5 мин", "5–10 мин", "10–20 мин", "Более 20 мин"];
export const middle = (ns: number[]) => shiftReviewMedian(ns);
export const medianPair = (n: number) => (n === 0 ? [] : n % 2 ? [n >> 1] : [(n >> 1) - 1, n >> 1]);
export const pulsePace = (p: Pulse) =>
  p.points.length ? (p.points.reduce((n, x) => n + x[6], 0) * 10) / p.points.length : null;
export const alias = (id: number) => "Фан " + String(id).padStart(3, "0");
/** The colour of a chat's number. */
export const badgeTone = (id: number) => ["mint", "ink", "peach", "sky", "gold"][id % 5];
export const fanLabel = (t: Thread, hide: boolean) => (hide ? null : t.name || t.username) || alias(t.id);
export const threadNote = (shift: number, thread: number) => "review/" + shift + "/" + thread;
export function parseReview(q: URLSearchParams, p: Pulse, c: Conversations): Selection {
  const small = (k: string, lower = 0, upper = 99999) => {
    const x = q.get(k);
    if (!x || !/^\d{1,5}$/.test(x)) return;
    const n = Number(x);
    return n >= lower && n <= upper ? n : undefined;
  };
  const xs = /^(\d{1,5})-(\d{1,5})$/.exec(q.get("span") ?? "");
  const span: Range =
    xs && p && Number(xs[2]) > Number(xs[1]) && Number(xs[2]) <= p.points.length ? [Number(xs[1]), Number(xs[2])] : null;
  const time = /^(\d{1,5})-(\d{1,5})$/.exec(q.get("during") ?? "");
  const show = filters.find((f) => f === q.get("show")) ?? "all";
  const target = c.threads.find((t) => t.key === q.get("chat"));
  const chat = target?.id;
  const msg = target?.messages.findIndex((m) => m.ref === q.get("msg")) ?? -1;
  const page = p.pages.findIndex((item) => item.pageLabel === q.get("page"));
  return {
    span,
    show,
    chat,
    msg: msg < 0 ? undefined : msg,
    page: page < 0 ? undefined : page,
    ...(time && span && show === "all" && q.get("mode") === "feed"
      ? { during: [Number(time[1]), Number(time[2])] as [number, number] }
      : {}),
    feed: q.get("mode") === "feed",
    ...(show === "pace" && parts.some((k) => k === q.get("part")) ? { part: q.get("part") as Part } : {}),
    bin: show === "median" ? small("bin", 0, 6) : undefined,
  };
}
export const reviewQuery = (s: Selection, tab: Tab, p: Pulse, c: Conversations) => {
  const q = new URLSearchParams();
  if (tab !== "pulse") q.set("review", tab);
  if (s.span) q.set("span", s.span.join("-"));
  if (s.show !== "all") q.set("show", s.show);
  if (s.page != null && p.pages[s.page]) q.set("page", p.pages[s.page]!.pageLabel);
  if (s.bin != null && s.show === "median") q.set("bin", String(s.bin));
  const t = c.threads.find((t) => t.id === s.chat);
  if (t) q.set("chat", t.key);
  if (t && s.msg != null && t.messages[s.msg]) q.set("msg", t.messages[s.msg]!.ref);
  if (s.part && s.show === "pace") q.set("part", s.part);
  if (s.during && s.show === "all" && s.feed && s.span) q.set("during", s.during.join("-"));
  if (s.feed) q.set("mode", "feed");
  return q;
};
export const moving = (p: Pulse, size: number, kind: "sent" | "received") => {
  const k = kind === "sent" ? 6 : 8;
  let n = 0;
  return p.points.map((pt, i) => {
    n += pt[k] - (p.points[i - size]?.[k] ?? 0);
    return n;
  });
};
export function tempoFall(p: Pulse, width = 10) {
  const sent = moving(p, width, "sent");
  let best: { from: number; to: number; before: number; after: number; drop: number } | undefined;
  const complete = Math.floor((p.end - p.start) / minute);
  for (let end = 2 * width; end <= Math.min(complete, sent.length); end++) {
    const before = sent[end - width - 1]!,
      after = sent[end - 1]!,
      drop = before - after;
    if (drop > 0 && (!best || drop > best.drop)) best = { from: end - width, to: end, before, after, drop };
  }
  return best;
}
export const isInSpan = (m: Utterance, p: Pulse, span: Range) => {
  const { from, to } = bounds(p, span);
  return !m.before && inTime(m.at, from, to, p.end);
};
export function waitFor(thread: Thread, m: Utterance) {
  return thread.waits.find(
    (w) => w.his && (m.side === "fan" ? w.since <= m.at && m.at <= w.to : w.to === m.at && w.by !== null),
  );
}
export const timeIndex = (t: Thread, at: number, side?: Utterance["side"]) =>
  t.messages.findIndex((m) => m.at === at && (!side || side === m.side));
export function focusWait(t: Thread, w?: Wait) {
  if (!w) return -1;
  const first = timeIndex(t, w.since, "fan");
  if (first >= 0) return first;
  const within = t.messages.findIndex((m) => m.side === "fan" && m.at >= w.since && m.at <= w.to);
  return within >= 0 ? within : timeIndex(t, w.to);
}
export function focusTime(t: Thread, at: number) {
  let best = -1,
    dist = Infinity;
  for (const [i, m] of t.messages.entries())
    if (!m.before && Math.abs(m.at - at) < dist) {
      best = i;
      dist = Math.abs(m.at - at);
    }
  return best;
}
export type Row = ReturnType<typeof inspectThread>;
export const labels: Record<Filter, string> = {
  all: "Все",
  look: "Стоит посмотреть",
  pace: "Исходящие",
  median: "Ответы",
  queue: "В очереди",
  waited: "Ждали > 10 мин",
  unanswered: "Без ответа",
  paid: "Платные",
  raw: "ИИ без правки",
  saved: "С заметкой",
  repeat: "Повторы",
  handover: "С прошлой смены",
  abandoned: "PPV без касания",
};
/** The first on a tie, just as a stable descending sort would pick it. */
function largest<T>(items: readonly T[], value: (item: T) => number): T | undefined {
  let best: T | undefined;
  let high = -Infinity;
  for (const item of items) {
    const score = value(item);
    if (score > high) {
      best = item;
      high = score;
    }
  }
  return best;
}

export function inspectThread(t: Thread, p: Pulse, span: Range, saved: boolean) {
  const { from, to } = bounds(p, span),
    probe = Math.min(to - 1, p.start + ((span?.[1] ?? p.points.length) - 0.5) * minute);
  const inside = (at: number) => inTime(at, from, to, p.end);
  const events: Moment[] = [], sent: Moment[] = [], fan: Moment[] = [], replies: Moment[] = [];
  for (let ix = 0; ix < t.messages.length; ix++) {
    const m = t.messages[ix]!;
    if (m.before || !inside(m.at)) continue;
    const event = { m, ix, thread: t };
    events.push(event);
    if (isSend(m)) sent.push(event);
    if (m.side === "fan" && !m.unseen) fan.push(event);
    if (isReply(m)) replies.push(event);
  }
  const waiting = t.waits.filter(
    (w) => w.his && w.from < to && w.to > from && (w.by !== null || !w.inherited || w.fanWrote),
  );
  const regular = waiting.filter(inQueue);
  const queue = regular.find((w) => w.from <= probe && w.to > probe);
  const late = waiting.find((w) => w.by === null && t.unanswered);
  const longest = largest(waiting, (w) => w.seconds);
  const overlap = (w: Wait) => Math.max(0, Math.min(w.to, to) - Math.max(w.from, from));
  // Prefer an open wait over a longer resolved one in the same chat.
  // At the exclusive right edge the answer belongs to the next range.
  const pending = regular.find((w) => w.to > to || (w.to === to && (w.by === null || to < p.end)));
  const during = pending ?? largest(regular, overlap);
  const payment = t.payments.find((e) => inside(e.at));
  const paid = events.find((e) => isOffer(e.m) || e.m.tip);
  const raw = events.find((e) => e.m.raw);
  const repeat = events.find((e) => e.m.repeats);
  const abandoned = events.find((e) => e.m.abandoned);
  const inherited = events.find((e) => e.m.tail);
  // A fan who wrote only before the shift belongs in its handover, never in the worker's missed replies.
  const priorWait = !span && t.silent
    ? t.waits.find((w) => w.his && w.inherited && w.by === null)
    : waiting.find((w) => w.inherited);
  const press = t.reasons.find((r) => r.strong && r.focus != null)?.focus;
  const touch = longest && longest.seconds > 600 ? focusWait(t, longest) : -1;
  const first = events.find((e) => e.m.mine || e.m.side === "fan")?.ix ?? events[0]?.ix;
  const base = first ?? (payment ? focusTime(t, payment.at) : focusWait(t, during ?? longest));
  const best = span ? (largest(replies, (e) => e.m.reply!)?.ix ?? base) : (press ?? base);
  const matches: Record<Filter, boolean> = {
    all: true,
    look: t.look > 0,
    median: !!replies.length,
    pace: !!sent.length,
    queue: !!queue,
    unanswered: t.unanswered && (!span || !!late),
    waited: t.waited && (!span || (longest?.seconds ?? 0) > 600),
    paid: span ? !!(payment || paid) : t.paid,
    raw: !!raw,
    saved,
    repeat: !!repeat,
    handover: !!inherited || !!priorWait,
    abandoned: !!abandoned,
  };
  const targets: Partial<Record<Filter, number | undefined>> = {
    all: span && pending ? focusWait(t, pending) : undefined,
    look: span ? best : (press ?? undefined),
    pace: sent[0]?.ix,
    queue: focusWait(t, queue),
    unanswered: focusWait(t, late),
    waited: touch,
    paid: paid?.ix ?? (payment ? focusTime(t, payment.at) : undefined),
    raw: raw?.ix,
    repeat: repeat?.ix,
    handover: inherited?.ix ?? focusWait(t, priorWait),
    abandoned: abandoned?.ix,
  };
  const busy = !span || !!(events.length || waiting.length || payment);
  return {
    t,
    busy,
    events,
    waiting,
    queue,
    pending,
    late,
    longest,
    during,
    sent,
    fan,
    replies,
    payment,
    matches,
    targets,
    best,
    base,
    firstAt: events[0]?.m.at ?? Infinity,
  };
}
export const indexed = (threads: Thread[], p: Pulse, span: Range, notes: Record<string, string>) =>
  threads.map((t) => inspectThread(t, p, span, !!notes[threadNote(p.id, t.id)])).filter((r) => r.busy);
export const matchesText = (v: string, q: string) => v.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase());
export function sortedRows(rows: Row[], show: Filter) {
  const weight = (r: Row) => {
    if (show === "look") return -r.t.look;
    if (show === "paid") return r.t.net;
    if (show === "pace") return r.sent.length;
    if (show === "queue") return r.queue ? -r.queue.from : -Infinity;
    if (show === "unanswered") return r.late?.seconds ?? 0;
    if (show === "waited") return r.longest?.seconds ?? 0;
    if (show === "median") return Math.max(0, ...r.replies.map((e) => e.m.reply ?? 0));
    return r.replies.length
      ? 5
      : r.sent.length && r.fan.length
        ? 4
        : r.fan.length
          ? 3
          : r.sent.length
            ? 2
            : r.during
              ? 1
              : 0;
  };
  return rows
    .filter((r) => r.matches[show])
    .sort((a, b) => weight(b) - weight(a) || a.firstAt - b.firstAt || a.t.id - b.t.id);
}
export function duringWait(all: Thread[], t: Thread, w: Wait, p: Pulse) {
  const from = Math.max(w.from, p.start),
    to = Math.min(p.end, w.to);
  const others = new Set<number>();
  let sent = 0,
    events = 0,
    fan = 0;
  for (const u of all)
    if (t !== u)
      for (const m of u.messages) {
        if (m.before || m.at < from || m.at >= to) continue;
        events++;
        if (isSend(m)) {
          sent++;
          others.add(u.id);
        }
        if (m.side === "fan" && !m.unseen) fan++;
      }
  const paused = p.pauses.reduce((acc, pause) => acc + Math.max(0, Math.min(to, pause.to) - Math.max(from, pause.from)), 0);
  return { sent, fan, events, others: others.size, paused: Math.round(paused / 1000) };
}
export const answerOrder = (rows: Row[]) =>
  rows.flatMap((r) => r.replies).sort((a, b) => a.m.reply! - b.m.reply! || a.m.at - b.m.at || a.thread.id - b.thread.id);
export const focused = (r: Row, show: Filter) => {
  const i = r.targets[show] ?? r.best;
  return i >= 0 ? i : Math.max(0, r.base);
};
/** The message a chat of the list opens at: what is looked for (a filter, a chosen time), and over the whole shift the latest. */
export const opensAt = (r: Row, show: Filter, span: Range) => {
  const aim = show === "all" ? undefined : r.targets[show];
  return span || (aim !== undefined && aim >= 0) ? focused(r, show) : r.t.messages.length - 1;
};
export function questionOf(t: Thread, w: Wait) {
  const i = focusWait(t, w);
  return i >= 0 ? t.messages[i] : undefined;
}
export const portions = (p: Pulse, span: Range) => {
  const [a, b] = span ?? [0, p.points.length],
    size = b - a;
  if (p.start + b * minute > p.end) return null;
  return size <= a ? ([a - size, a] as [number, number]) : null;
};

export const parts = ["reply", "first", "more", "tail"] as const;
export type Part = (typeof parts)[number];
export const partNames: Record<Part, string> = {
  reply: "Ответы",
  first: "Первые исходящие",
  more: "Продолжения",
  tail: "С прошлой смены",
};
export const partHelp: Record<Part, string> = {
  reply: "Закрыли ожидание фана в этой смене. Ответы без Hi, вошедшие в темп.",
  first: "Первое личное исходящее чаттера в этом чате за смену, когда фан не ждал. Без Hi. Это может быть давний фан.",
  more: "Следующие исходящие в том же чате, которыми чаттер не закрывал ожидание фана.",
  tail: "Ответы ожидавшим с прошлой смены, которые в текущую не писали.",
};
export function activityPart(e: Moment): Part {
  if (e.m.tail && e.m.reply != null) return "tail";
  if (e.m.reply != null) return "reply";
  return e.thread.messages.findIndex(isSend) === e.ix ? "first" : "more";
}
export function tempoParts(c: Conversations, p: Pulse, span: Range) {
  const curr = bounds(p, span),
    previous = portions(p, span);
  const was = previous ? bounds(p, previous) : null;
  const counts = () => ({ reply: 0, first: 0, more: 0, tail: 0 });
  const now = counts(),
    before = counts();
  for (const t of c.threads) {
    let start = true;
    for (const m of t.messages) {
      if (!isSend(m)) continue;
      const part = m.reply != null ? (m.tail ? "tail" : "reply") : start ? "first" : "more";
      start = false;
      if (inTime(m.at, curr.from, curr.to, p.end)) now[part]++;
      else if (was && inTime(m.at, was.from, was.to, p.end)) before[part]++;
    }
  }
  return { now, before: was ? before : null, prior: previous };
}

export function tempoChange({ now, before }: ReturnType<typeof tempoParts>) {
  if (!before) return "";
  const delta = (k: Part) => now[k] - before[k];
  const total = parts.reduce((sum, k) => sum + delta(k), 0);
  const [biggest, second] = parts.filter((k) => delta(k)).sort((a, b) => Math.abs(delta(b)) - Math.abs(delta(a)));
  if (!biggest) return "Состав исходящих не изменился";
  const main = total
    ? parts
        .filter((k) => Math.sign(total) === Math.sign(delta(k)))
        .sort((a, b) => Math.abs(delta(b)) - Math.abs(delta(a)))[0]
    : biggest;
  const other = main === "reply" ? (biggest === "reply" ? second : biggest) : "reply";
  const what: Record<Part, string> = {
    reply: "ответов",
    first: "первых исходящих",
    more: "продолжений",
    tail: "ответов с прошлой смены",
  };
  const fact = (k: Part) =>
    what[k] + (delta(k) ? " на " + Math.abs(delta(k)) + (delta(k) > 0 ? " больше" : " меньше") : " столько же");
  const phrase = fact(main ?? biggest);
  return phrase.charAt(0).toUpperCase() + phrase.slice(1) + (other ? ", " + fact(other) : "");
}

export function waitingWindow(sel: Selection, c: Conversations, p: Pulse) {
  if (!sel.during || !sel.feed || sel.show !== "all" || !sel.span) return null;
  const [id, index] = sel.during,
    t = c.threads.find((r) => r.id === id),
    w = t?.waits[index];
  if (!t || !w) return null;
  const from = Math.max(w.from, p.start),
    to = Math.min(p.end, w.to);
  const want = spanOf(p, from, to);
  if (sel.span[0] !== want[0] || sel.span[1] !== want[1]) return null;
  const ix = timeIndex(t, w.to);
  return { t, w, from, to, work: duringWait(c.threads, t, w, p), ix: ix >= 0 ? ix : focusWait(t, w) };
}
