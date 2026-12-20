import { describe, expect, it } from "vitest";

import {
  SHIFT_BOOK_REVISION,
  shiftBookWorkJson,
  shiftBookWorkOf,
  type ShiftBookDirtyDay,
  type ShiftBookEntry,
  type ShiftBookShiftEntry,
} from "@agency_hub_core/db";

import {
  cutWholeWork,
  peopleWorkOfWhole,
  scopesOfWhole,
  viewsOfWhole,
  workOfMinutes,
  type ActivityMinute,
  type ComputedWork,
  type SentMinute,
  type WholeWork,
  type WorkPerson,
} from "../apps/runtime/src/services/chatter-shifts.ts";
import {
  assembleWholeWorkBook,
  bookWindowOf,
  firstWorkDifference,
  mergeIntervals,
  moscowDaysBetween,
  workKey,
} from "../apps/runtime/src/services/shift-book.ts";

// The shift book's read is the live read to the byte (shift-book.ts): a month of five logins' minutes and sends, the
// book as the shift-rows job leaves it, and the read assembled from the book and the live reads it asks for — marked
// days, stale rows, the owner's and the test team's logins, a read that ends before now, a coverage that begins late.

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-19T09:00:00Z");
const msk = (day: string, time: string) => Date.parse(`${day}T${time}:00+03:00`);

const PAGES = new Map([["p-1", 1], ["p-2", 2], ["p-3", 3]]);
const OWNER = 14;
const TEST = 15;

interface Minute extends ActivityMinute {
  pageId: number;
}

interface World {
  minutes: Map<number, Minute[]>;
  sent: Map<number, SentMinute[]>;
  names: Map<number, string>;
}

/** A deterministic stream of numbers in [0, 1). */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/** A month of work: a day chatter with a lunch break, a night chatter, look-ins, the owner, a test login. */
function worldOf(): World {
  const minutes = new Map<number, Minute[]>();
  const sent = new Map<number, SentMinute[]>();
  const next = random(7);
  const work = (userId: number, from: number, to: number, page: string, every: number, alsoOn?: string) => {
    const list = minutes.get(userId) ?? [];
    const sends = sent.get(userId) ?? [];
    for (let at = from; at < to; at += MINUTE) {
      // Some minutes open without an action; a quiet stretch now and then (under the idle that ends work).
      const quiet = next() < 0.08;
      list.push({ at, pageLabel: page, pageId: PAGES.get(page)!, input: !quiet });
      if (!quiet && Math.round((at - from) / MINUTE) % every === 0) sends.push({ at, pageLabel: page, messages: 1 + Math.floor(next() * 2) });
    }
    // The page left open after the last action.
    for (let at = to; at < to + 4 * MINUTE; at += MINUTE) list.push({ at, pageLabel: page, pageId: PAGES.get(page)!, input: false });
    // Messages on a page with no minute of anyone (a page of messages alone).
    if (alsoOn !== undefined) sends.push({ at: from + 30 * MINUTE, pageLabel: alsoOn, messages: 3 });
    minutes.set(userId, list);
    sent.set(userId, sends);
  };
  for (const day of moscowDaysBetween(Date.parse("2026-11-12T00:00:00+03:00"), NOW)) {
    const jitter = () => Math.floor(next() * 40) * MINUTE;
    if (msk(day, "10:00") < NOW) {
      work(11, msk(day, "10:00") + jitter(), msk(day, "13:30"), "p-1", 3, "p-3");
      // Back after lunch within the hour that ends work: one shift with a pause; or a new one.
      work(11, msk(day, "14:00") + jitter() * 2, msk(day, "18:00"), "p-1", 3);
    }
    if (msk(day, "22:00") < NOW) work(12, msk(day, "22:00") + jitter(), msk(day, "22:00") + 7 * HOUR, next() < 0.5 ? "p-1" : "p-2", 4);
    for (const time of ["08:00", "13:00", "20:00"]) {
      const at = msk(day, time) + jitter();
      if (at < NOW) work(13, at, at + 8 * MINUTE + jitter() / 4, "p-2", 2);
    }
    if (msk(day, "12:00") < NOW && next() < 0.6) work(OWNER, msk(day, "12:00"), msk(day, "15:00"), "p-1", 5);
    if (msk(day, "09:00") < NOW && next() < 0.5) work(TEST, msk(day, "09:00"), msk(day, "12:00"), "p-2", 3);
  }
  for (const list of minutes.values()) list.sort((a, b) => a.at - b.at || a.pageId - b.pageId);
  const names = new Map([[11, "day"], [12, "night"], [13, "looks"], [OWNER, "owner"], [TEST, "t-test"]]);
  return {
    // Within the clock of the read: nothing after now.
    minutes: new Map([...minutes].map(([id, list]) => [id, list.filter((one) => one.at < NOW)])),
    sent: new Map([...sent].map(([id, list]) => [id, list.filter((one) => one.at < NOW)])),
    names,
  };
}

const WORLD = worldOf();
const OWNERS = new Set([OWNER]);
const TESTS = new Set([TEST]);

/** `readWholeWork` over the synthetic world: every login's `workOfMinutes` of [from, to). */
function wholeOf(world: World, input: { from: Date; to: Date; now: Date; userIds?: readonly number[] }): WholeWork {
  const from = input.from.getTime();
  const to = input.to.getTime();
  const people = new Map<number, WorkPerson>();
  const whole = new Map<number, ComputedWork[]>();
  for (const userId of [...world.minutes.keys()].sort((a, b) => a - b)) {
    if (input.userIds !== undefined && !input.userIds.includes(userId)) continue;
    const minutes = world.minutes.get(userId)!.filter((one) => one.at >= from && one.at < to);
    if (minutes.length === 0) continue;
    const sent = (world.sent.get(userId) ?? []).filter((one) => one.at >= from && one.at < to);
    whole.set(userId, workOfMinutes(minutes, sent, input.now.getTime()));
    people.set(userId, {
      username: world.names.get(userId)!, pageIds: new Map(minutes.map((one) => [one.pageLabel, one.pageId])), sent,
      inputMinutes: minutes.flatMap((one) => (one.input ? [one.at] : [])),
    });
  }
  return {
    people, whole, owners: OWNERS, test: TESTS,
    labelsOf: async (scope) => new Set([...world.minutes.values()].flat()
      .filter((one) => one.at >= from && one.at < to && scope.has(one.pageId)).map((one) => one.pageLabel)),
  };
}

/** The book as the shift-rows job leaves it after keeping [coveredFrom, coveredTo): what each pass wrote last. */
function bookOf(world: World, coveredFrom: number, coveredTo: number) {
  const computed = wholeOf(world, { from: new Date(coveredFrom - DAY), to: new Date(coveredTo), now: new Date(coveredTo) });
  const shifts: ShiftBookShiftEntry[] = [];
  const visits: ShiftBookEntry[] = [];
  for (const [userId, pieces] of computed.whole) {
    for (const raw of pieces) {
      if (raw.startedAt < coveredFrom) continue;
      // As the rows are planned: an owner's login's work holds no sale.
      const work = OWNERS.has(userId) ? { ...raw, salesSince: new Map<string, number>() } : raw;
      const stored = shiftBookWorkOf(JSON.parse(shiftBookWorkJson(work, OWNERS.has(userId))));
      const entry = { userId, startedAt: new Date(work.startedAt), endedAt: new Date(work.endedAt), revision: SHIFT_BOOK_REVISION, stored };
      if (work.kind === "shift") shifts.push(work.ongoing ? { ...entry, state: "going", stored: null, revision: null } : { ...entry, state: "closed" });
      else visits.push(entry);
    }
  }
  return { shifts, visits };
}

interface Case {
  from: number;
  to: number;
  coveredFrom: number;
  coveredTo?: number;
  marks?: ShiftBookDirtyDay[];
  /** A change to the book before the read. */
  edit?: (book: ReturnType<typeof bookOf>) => void;
}

async function readBoth(input: Case) {
  const coveredTo = input.coveredTo ?? NOW - 5 * MINUTE;
  const read = { from: input.from, to: input.to };
  const window = bookWindowOf({ coveredFrom: new Date(input.coveredFrom), coveredTo: new Date(coveredTo), revision: SHIFT_BOOK_REVISION }, read, NOW);
  if (window === null) throw new Error("the book holds too little of the read");
  const book = bookOf(WORLD, input.coveredFrom, coveredTo);
  input.edit?.(book);
  const inWindow = (entry: ShiftBookEntry) => entry.startedAt.getTime() >= window.bookFrom && entry.startedAt.getTime() < window.bookTo;
  const live = wholeOf(WORLD, { from: new Date(input.from), to: new Date(input.to), now: new Date(NOW) });
  const asked: Array<{ from: number; to: number; userIds?: readonly number[] }> = [];
  const assembled = await assembleWholeWorkBook({
    read, now: new Date(NOW), ...window, owners: OWNERS, test: TESTS,
    shifts: book.shifts.filter(inWindow), visits: book.visits.filter(inWindow), marks: input.marks ?? [],
    liveRead: async (one) => {
      asked.push({ from: one.from.getTime(), to: one.to.getTime(), ...(one.userIds === undefined ? {} : { userIds: one.userIds }) });
      return wholeOf(WORLD, one);
    },
    names: async (userIds) => ({ usernames: new Map(userIds.map((id) => [id, WORLD.names.get(id)!])), pageIdOf: PAGES }),
    labelsOf: live.labelsOf,
  });
  return { live, book: assembled.whole, plan: assembled.plan, asked };
}

/** Every view the team's reads cut, live and from the book, compared piece by piece. */
async function expectSameViews(live: WholeWork, book: WholeWork) {
  expect(firstWorkDifference(cutWholeWork(live, null, "both"), cutWholeWork(book, null, "both"))).toBeNull();
  for (const realm of ["live", "test"] as const) {
    expect(firstWorkDifference(cutWholeWork(live, null, realm), cutWholeWork(book, null, realm))).toBeNull();
  }
  for (const pages of [[1], [2], [3], [1, 2], [2, 3]]) {
    expect(firstWorkDifference(await peopleWorkOfWhole(live, { pages }), await peopleWorkOfWhole(book, { pages }))).toBeNull();
    const [a, b] = [await viewsOfWhole(live, { scope: pages, realm: "live" }), await viewsOfWhole(book, { scope: pages, realm: "live" })];
    expect(firstWorkDifference(a.scoped, b.scoped)).toBeNull();
    expect(firstWorkDifference(a.everyone, b.everyone)).toBeNull();
  }
  const [a, b] = [await scopesOfWhole(live, { scopes: ["all", [1]], realm: "live" }), await scopesOfWhole(book, { scopes: ["all", [1]], realm: "live" })];
  a.scoped.forEach((view, at) => expect(firstWorkDifference(view, b.scoped[at]!)).toBeNull());
  // Names and the order of the logins too.
  expect([...book.people].map(([id, person]) => [id, person.username])).toEqual([...live.people].filter(([id]) => (live.whole.get(id) ?? []).length > 0)
    .map(([id, person]) => [id, person.username]));
}

const FOURTEEN = { from: NOW - 29 * DAY, to: NOW };

describe("the shift book's read", () => {
  it("is the live read of a 14-day team window, most of it from the book", async () => {
    const { live, book, plan, asked } = await readBoth({ ...FOURTEEN, coveredFrom: msk("2026-11-14", "00:00") });
    await expectSameViews(live, book);
    expect(plan.fromBook).toBeGreaterThan(40);
    // The head (its first day and two more) and the tail (the last three days); the owner's and the test login whole.
    const everyone = asked.filter((one) => one.userIds === undefined);
    expect(everyone.reduce((sum, one) => sum + (one.to - one.from), 0)).toBeLessThan(7 * DAY);
    expect(asked.find((one) => one.userIds !== undefined)).toEqual({ ...FOURTEEN, userIds: [OWNER, TEST] });
  });

  it("is the live read of a 31-day window and of a window that ends before now", async () => {
    const thirty = await readBoth({ from: NOW - 62 * DAY, to: NOW, coveredFrom: msk("2026-11-13", "00:00") });
    await expectSameViews(thirty.live, thirty.book);
    const past = await readBoth({ from: NOW - 20 * DAY, to: NOW - 6 * DAY, coveredFrom: msk("2026-11-13", "00:00") });
    await expectSameViews(past.live, past.book);
    expect(past.plan.fromBook).toBeGreaterThan(20);
  });

  it("computes the days before the coverage live", async () => {
    const { live, book, plan } = await readBoth({ ...FOURTEEN, coveredFrom: msk("2026-12-05", "00:00") });
    await expectSameViews(live, book);
    expect(plan.bookFrom).toBe(msk("2026-12-05", "00:00"));
  });

  it("computes marked days live, of everyone and of one login", async () => {
    const marks: ShiftBookDirtyDay[] = [{ day: "2026-12-08", userId: null }, { day: "2026-12-11", userId: 12 }, { day: "2026-12-12", userId: 12 }];
    // The book wrong on those days (as a late send leaves it): the read never takes it.
    const edit = (book: ReturnType<typeof bookOf>) => {
      for (const entry of [...book.shifts, ...book.visits]) {
        const day = new Date(entry.startedAt.getTime() + 3 * HOUR).toISOString().slice(0, 10);
        const marked = day === "2026-12-08" || (entry.userId === 12 && (day === "2026-12-11" || day === "2026-12-12"));
        if (marked && entry.stored !== null) entry.stored = { ...entry.stored, work: { ...entry.stored.work, workedMinutes: entry.stored.work.workedMinutes + 7 } };
      }
    };
    const { live, book, plan, asked } = await readBoth({ ...FOURTEEN, coveredFrom: msk("2026-11-14", "00:00"), marks, edit });
    await expectSameViews(live, book);
    expect(plan.dirtyAll.has("2026-12-08")).toBe(true);
    expect(asked.some((one) => one.userIds?.includes(12) === true && one.userIds.length === 1)).toBe(true);
  });

  it("takes what it holds: a wrong piece of an unmarked day shows", async () => {
    let changed: ShiftBookEntry | null = null;
    const edit = (book: ReturnType<typeof bookOf>) => {
      changed = book.shifts.find((entry) => entry.userId === 11 && entry.state === "closed" && entry.startedAt.getTime() > msk("2026-12-09", "00:00")) ?? null;
      if (changed?.stored) changed.stored = { ...changed.stored, work: { ...changed.stored.work, workedMinutes: changed.stored.work.workedMinutes + 7 } };
    };
    const { live, book } = await readBoth({ ...FOURTEEN, coveredFrom: msk("2026-11-14", "00:00"), edit });
    expect(changed).not.toBeNull();
    expect(firstWorkDifference(cutWholeWork(live, null, "both"), cutWholeWork(book, null, "both"))).toMatch(/^login 11, /);
  });

  it("computes a stale row's days live: going, not written, another revision, written for an owner", async () => {
    const edit = (book: ReturnType<typeof bookOf>) => {
      const closed = book.shifts.filter((entry) => entry.state === "closed" && entry.userId !== OWNER);
      const [going, unwritten, revised, owner] = [closed[3]!, closed[9]!, closed[15]!, closed[21]!];
      for (const entry of [going, unwritten, revised, owner]) {
        // Wrong work in each, so taking it would show.
        if (entry.stored !== null) entry.stored = { ...entry.stored, work: { ...entry.stored.work, workedMinutes: 1 } };
      }
      Object.assign(going, { state: "going" });
      Object.assign(unwritten, { stored: null, revision: null });
      Object.assign(revised, { revision: SHIFT_BOOK_REVISION + 1 });
      Object.assign(owner, { stored: { ...owner.stored!, owner: true } });
      book.visits[5]!.stored = { ...book.visits[5]!.stored!, work: { ...book.visits[5]!.stored!.work, ongoing: true, workedMinutes: 1 } };
    };
    const { live, book, plan } = await readBoth({ ...FOURTEEN, coveredFrom: msk("2026-11-14", "00:00"), edit });
    await expectSameViews(live, book);
    expect(plan.dirtyOf.size).toBeGreaterThan(0);
  });

  it("drops a piece of the book that a live piece of the tail overlaps: where the two meet, the live one wins", async () => {
    const bookTo = NOW - 48 * HOUR;
    const live = wholeOf(WORLD, { from: new Date(FOURTEEN.from), to: new Date(NOW), now: new Date(NOW) });
    const tail = live.whole.get(13)!.find((work) => work.startedAt >= bookTo)!;
    // A look-in the book holds from before the tail into its first live piece (a row the job left wrong).
    const edit = (book: ReturnType<typeof bookOf>) => {
      const model = book.visits.find((entry) => entry.userId === 13)!;
      const work = { ...model.stored!.work, startedAt: bookTo - 40 * MINUTE, endedAt: tail.startedAt + MINUTE };
      book.visits.push({ ...model, startedAt: new Date(work.startedAt), endedAt: new Date(work.endedAt), stored: { ...model.stored!, work } });
    };
    const both = await readBoth({ ...FOURTEEN, coveredFrom: msk("2026-11-14", "00:00"), edit });
    await expectSameViews(both.live, both.book);
  });
});

describe("the book's window", () => {
  const coverage = { coveredFrom: new Date(NOW - 40 * DAY), coveredTo: new Date(NOW - 5 * MINUTE), revision: SHIFT_BOOK_REVISION };

  it("leaves the read's first day, its last, the last two days and the job's own to the live count", () => {
    expect(bookWindowOf(coverage, FOURTEEN, NOW)).toEqual({ bookFrom: FOURTEEN.from + DAY, bookTo: NOW - 48 * HOUR });
    // The job stopped a day ago: what it may still rewrite is live.
    expect(bookWindowOf({ ...coverage, coveredTo: new Date(NOW - DAY) }, FOURTEEN, NOW)?.bookTo).toBe(NOW - DAY - 47 * HOUR);
  });

  it("is none for another revision, no coverage, or too little of it", () => {
    expect(bookWindowOf(null, FOURTEEN, NOW)).toBeNull();
    expect(bookWindowOf({ ...coverage, revision: SHIFT_BOOK_REVISION + 1 }, FOURTEEN, NOW)).toBeNull();
    expect(bookWindowOf({ ...coverage, coveredFrom: new Date(NOW - 3 * DAY) }, FOURTEEN, NOW)).toBeNull();
    expect(bookWindowOf(coverage, { from: NOW - 4 * DAY, to: NOW }, NOW)).toBeNull();
  });
});

describe("a piece in the book", () => {
  const work: ComputedWork = {
    kind: "shift", startedAt: NOW - 10 * HOUR, endedAt: NOW - 2 * HOUR, ongoing: false, workedMinutes: 440,
    pauses: [{ from: NOW - 6 * HOUR, to: NOW - 5 * HOUR }], lastInputAt: NOW - 2 * HOUR - 10 * MINUTE, lastBeatAt: NOW - 2 * HOUR - MINUTE,
    // p-3: messages alone, no active minute; the maps' order is not alphabetical.
    pages: new Map([["p-2", 30], ["p-1", 400]]), messages: new Map([["p-2", 12], ["p-1", 180], ["p-3", 4]]),
    salesSince: new Map([["p-2", NOW - 9 * HOUR], ["p-1", NOW - 10 * HOUR]]),
  };

  it("comes back as it was written: every page, the maps in their order", () => {
    const back = shiftBookWorkOf(JSON.parse(shiftBookWorkJson(work, false)));
    expect(back?.owner).toBe(false);
    expect(workKey(back!.work)).toBe(workKey(work));
    expect([...back!.work.messages.keys()]).toEqual(["p-2", "p-1", "p-3"]);
    expect(back!.work.pages.has("p-3")).toBe(false);
    expect(shiftBookWorkOf(shiftBookWorkJson(work, true))?.owner).toBe(true);
  });

  it("is none in another shape", () => {
    expect(shiftBookWorkOf(null)).toBeNull();
    expect(shiftBookWorkOf({ ...JSON.parse(shiftBookWorkJson(work, false)), pages: { "p-1": 1 } })).toBeNull();
    expect(shiftBookWorkOf({ ...JSON.parse(shiftBookWorkJson(work, false)), owner: undefined })).toBeNull();
    expect(shiftBookWorkOf("{")).toBeNull();
  });

  it("compares maps by key regardless of SQL hash-aggregate order of same-minute sends", () => {
    const start = msk("2026-12-10", "16:16");
    const minutes: ActivityMinute[] = Array.from({ length: 70 }, (_, offset) => ({ at: start + offset * MINUTE, pageLabel: "p-1", input: true }));
    const sentA: SentMinute[] = [
      { at: start + 5 * MINUTE, pageLabel: "p-2", messages: 20 },
      { at: start + 5 * MINUTE, pageLabel: "p-1", messages: 30 },
    ];
    const sentB: SentMinute[] = [...sentA].reverse();
    const [a] = workOfMinutes(minutes, sentA, NOW);
    const [b] = workOfMinutes(minutes, sentB, NOW);
    expect([...a!.messages.keys()]).toEqual(["p-1", "p-2"]);
    expect([...b!.messages.keys()]).toEqual(["p-1", "p-2"]);
    expect(workKey(a!)).toBe(workKey(b!));

    // A previously stored row with reversed insertion order still matches canonically, while a real value diff fails.
    const reordered: ComputedWork = {
      ...work,
      pages: new Map([...work.pages].reverse()),
      messages: new Map([...work.messages].reverse()),
      salesSince: new Map([...work.salesSince].reverse()),
    };
    expect(workKey(reordered)).toBe(workKey(work));
    expect(workKey({ ...work, messages: new Map([...work.messages, ["p-3", 5]]) })).not.toBe(workKey(work));
  });
});

describe("intervals and days", () => {
  it("joins overlapping and touching intervals", () => {
    expect(mergeIntervals([{ from: 5, to: 9 }, { from: 0, to: 2 }, { from: 2, to: 4 }, { from: 8, to: 12 }, { from: 20, to: 20 }]))
      .toEqual([{ from: 0, to: 4 }, { from: 5, to: 12 }]);
  });

  it("names the Moscow days of a stretch", () => {
    expect(moscowDaysBetween(msk("2026-12-01", "23:30"), msk("2026-12-03", "00:10"))).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
  });
});
