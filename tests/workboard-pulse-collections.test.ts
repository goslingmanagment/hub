import { describe, expect, it } from "vitest";
import {
  collections, compare, elapsed, inRadar, marked, markKey, millis, sortLabels, visible, whale,
  type Mark, type Marks, type Row, type Sort,
} from "../apps/workboard/src/screens/fans/pulse/model.ts";

// Check the single-pass grouping against independent filters for every queue.

function originalCompare(key: Sort) {
  return (a: Row, b: Row) => {
    if (key === "gap" && a.lastIn !== b.lastIn) return (millis(a.lastIn) || Infinity) - (millis(b.lastIn) || Infinity);
    if (key === "team") {
      const last = (r: Row) => millis(r.otherContact?.at ?? r.lastOut) || Infinity;
      if (last(a) !== last(b)) return last(a) - last(b);
    }
    if (key === "rank" && a.rank !== b.rank) return (a.rank ?? Infinity) - (b.rank ?? Infinity);
    if (key === "seen") return millis(b.seenAt) - millis(a.seenAt);
    if (key === "tip") return millis(b.lastTip) - millis(a.lastTip);
    if (key === "last") return millis(b.lastIn) - millis(a.lastIn);
    if (key === "paid") return millis(b.lastPaid) - millis(a.lastPaid);
    if (key === "active") return b.metrics.active28 - a.metrics.active28;
    if (key === "spend30") return b.metrics.spend30Mills - a.metrics.spend30Mills;
    if (key === "due" && a.nextCheck !== b.nextCheck) return (millis(a.nextCheck) || Infinity) - (millis(b.nextCheck) || Infinity);
    if (key === "author") return millis(b.lastByMe) - millis(a.lastByMe);
    if (key === "priority") {
      if (a.priority !== b.priority) return b.priority - a.priority;
      const recent = (row: Row) => row.shift || ["answer", "check"].includes(row.lane) ||
        (!row.reconnect && ["personal", "return"].includes(row.lane)) ? row.metrics.spend30Mills : 0;
      if (recent(a) !== recent(b)) return recent(b) - recent(a);
    }
    return b.grossMills - a.grossMills || a.member - b.member;
  };
}

function originalCollections(rows: Row[], marks: Marks, asOf: string) {
  const tipsFrom = millis(asOf) - 7 * 86_400_000;
  const current = rows.filter(visible);
  const paused = (r: Row) => marks.get(markKey(r)) === "later";
  const focus = current.filter((r) => {
    if (!r.shift || !r.reconnect || !["return", "personal"].includes(r.lane) || marks.has(markKey(r))) return false;
    if (r.nextCheck && r.nextCheck > asOf) return false;
    return [r.lastIn, r.lastOut, r.otherContact?.at].every(t => !t || millis(asOf) - millis(t) >= 24 * HOUR);
  }).sort(originalCompare("priority"));
  const frozen = rows.filter((r) => r.review?.checkpoint);
  const due = millis(asOf) + 2 * 86_400_000;
  return {
    shift: { label: "На смену", rows: focus },
    reconnect: { label: "Пора написать", rows: current.filter((r) => r.reconnect) },
    risk: { label: "По сроку", rows: current.filter(inRadar) },
    answer: { label: "Ответить", rows: current.filter((r) => r.lane === "answer") },
    return: { label: "Вернуть", rows: current.filter((r) => r.lane === "return") },
    personal: { label: "Личное", rows: current.filter((r) => r.lane === "personal") },
    check: { label: "Проверить", rows: current.filter((r) => r.lane === "check" || !r.reconnect && ["return", "personal"].includes(r.lane)) },
    all: { label: "Все видимые", rows: current },
    soon: { label: "На подходе", rows: current.filter((r) => r.signal === "soon") },
    whales: { label: "Киты от $600", rows: current.filter(whale) },
    whaleRisk: { label: "Киты в риске", rows: current.filter((r) => whale(r) && inRadar(r)) },
    afterGoal: { label: "Киты после сбора", rows: current.filter((r) => whale(r) && r.hasChat && r.signal !== "missing" && r.fundraiser?.afterDialogue) },
    cohort: { label: "Исходная группа", rows: frozen },
    reviewed: { label: "Ручной разбор", rows: frozen.filter((r) => r.review?.checkpoint?.outcome) },
    important: { label: "От $250", rows: current.filter((r) => r.important) },
    written: { label: "Я писал лично за 30 дней", rows: current.filter((r) => r.lastByMe) },
    planned: { label: "Даты команды", rows: current.filter((r) => r.teamDate?.schedule) },
    upcoming: { label: "Проверка за 48 ч", rows: current.filter((r) => millis(r.nextCheck) > millis(asOf) && millis(r.nextCheck) <= due) },
    returns: { label: "Вернулись за 48 ч", rows: current.filter((r) => r.recentReturn) },
    guard: { label: "Ограничения", rows: current.filter((r) => r.caution || r.reason === "boundary" || r.reason === "chargeback") },
    sent: { label: "Отправки", rows: current.filter((r) => r.dispatch !== "none") },
    tips: { label: "Чаевые за 7 дней", rows: current.filter((r) => r.lastTip && millis(r.lastTip) >= tipsFrom) },
    tasks: { label: "С заданием", rows: current.filter((r) => r.queue) },
    mine: { label: "Мои задания", rows: current.filter((r) => r.queue?.mine) },
    pause: { label: "Пауза", rows: current.filter((r) => r.lane === "hold" || r.lane === "wait") },
    later: { label: "Отложены", rows: current.filter(paused) },
    seen: { label: "Просмотрено", rows: current.filter((r) => marks.get(markKey(r)) === "seen") },
    access: { label: "Сверить доступ", rows: rows.filter((r) => ["unknown", "unchecked"].includes(r.account)
      || ["blocked", "deleted"].includes(r.account) && ["message", "payment", "permission"].includes(r.access?.signal ?? "")) },
    channel: { label: "Чат недоступен", rows: current.filter((r) => r.reason === "access") },
    other: { label: "Вне доступа", rows: rows.filter((r) => !visible(r) && r.account !== "legacy") },
    archive: { label: "Архив", rows: rows.filter((r) => r.account === "legacy") },
  };
}

const asOf = "2026-12-20T12:00:00.000Z";
const HOUR = 3_600_000;

/** A small deterministic generator: every run checks the same rows. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

function rowsOf(count: number, seed: number): Row[] {
  const next = random(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const moment = (from: number, to: number) => pick([null, new Date(Date.parse(asOf) + (from + next() * (to - from)) * HOUR).toISOString()]);
  return Array.from({ length: count }, (_, member) => ({
    member, version: "v" + member, name: "fan " + member, rank: pick([null, member + 1]),
    account: pick(["seen", "seen", "seen", "seen", "legacy", "deleted", "blocked", "unknown", "unchecked"]),
    access: pick([undefined, { signal: "message" }, { signal: "payment" }, { signal: "permission" }, { signal: "online" }]),
    hasChat: next() > 0.2, shift: next() > 0.6,
    reconnect: next() > 0.7,
    teamDate: pick([null, { revision: 1, schedule: null }, { revision: 2, schedule: { purpose: "topic", day: "2026-12-24" } }]),
    lane: pick(["answer", "return", "personal", "check", "wait", "hold", "archive"]),
    signal: pick(["fade", "lost", "soon", "pay", "quiet", "start", "few", "stable", "archive", "never", "missing"]),
    reason: pick(["boundary", "chargeback", "topic", "waiting", "access"]),
    dispatch: pick(["none", "sent", "record", "post"]),
    grossMills: Math.floor(next() * 5) * 300_000, priority: Math.floor(next() * 4),
    important: next() > 0.5, recentReturn: next() > 0.8, caution: pick([null, "budget"]),
    lastIn: moment(-900, 0), lastOut: moment(-900, 0), seenAt: moment(-100, 0), lastPaid: moment(-900, 0), lastByMe: moment(-700, 0),
    // Around the edges of «за 7 дней» and «за 48 ч».
    lastTip: pick([moment(-400, 0), new Date(Date.parse(asOf) - 168 * HOUR).toISOString()]),
    nextCheck: pick([moment(-20, 100), asOf, new Date(Date.parse(asOf) + 48 * HOUR).toISOString()]),
    queue: pick([null, { mine: true }, { mine: false }]),
    fundraiser: pick([null, { afterDialogue: true }, { afterDialogue: false }]),
    review: pick([null, {}, { checkpoint: {} }, { checkpoint: { outcome: "care" } }]),
    metrics: { active28: Math.floor(next() * 5), spend30Mills: Math.floor(next() * 5) * 1000 },
  })) as unknown as Row[];
}

const plain = (groups: Record<string, { label: string; rows: Row[] }>) =>
  Object.entries(groups).map(([key, group]) => [key, group.label, group.rows.map((row) => row.member)]);

describe("the queues of «Пульс»", () => {
  it.each([1, 2, 3])("hold the same fans in the same order as a filter per queue (rows %i)", (seed) => {
    const rows = rowsOf(400, seed);
    const marks: Marks = new Map(rows.filter((row) => row.member % 5 === 0).map((row) => [markKey(row), row.member % 2 ? "seen" : "later"] as [string, Mark]));
    const now = plain(marked(collections(rows, asOf), marks));
    expect(now).toEqual(plain(originalCollections(rows, marks, asOf)));
    // Every queue is really tried.
    expect(now.filter(([, , members]) => (members as number[]).length === 0)).toEqual([]);
  });

  it.each(Object.keys(sortLabels) as Sort[])("sorts by «%s» as before", (key) => {
    const rows = rowsOf(300, 7);
    expect([...rows].sort(compare(key)).map((row) => row.member)).toEqual([...rows].sort(originalCompare(key)).map((row) => row.member));
  });

  it("does not reorder the rows it was given, and an empty page has every queue empty", () => {
    const rows = rowsOf(50, 9);
    const before = rows.map((row) => row.member);
    collections(rows, asOf);
    expect(rows.map((row) => row.member)).toEqual(before);
    expect(plain(collections([], asOf))).toEqual(plain(originalCollections([], new Map(), asOf)));
  });

  it("counts the time passed from the answer's own moment, also when the next answer comes", () => {
    const at = "2026-12-20T10:30:00.000Z";
    expect(elapsed(asOf, at)).toBe("1 ч");
    expect(elapsed("2026-12-22T12:30:00.000Z", at)).toBe("2 д 2 ч");
    expect(elapsed(asOf, at)).toBe("1 ч");
    expect(elapsed(asOf, null)).toBe("—");
  });
});
