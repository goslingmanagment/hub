import { expect, vi } from "vitest";

import type { AccountShiftsQuery } from "@agency_hub_core/contracts";
import {
  accountCurrentShiftBuilder, accountShiftJournalBuilder, teamPeopleSummaryBuilder, teamPersonSalesBuilder, teamPersonShiftsBuilder, teamShiftReportsBuilder, teamShiftSalesBuilder, moscowDayOfMs, ownShiftsWindow,
  type WbBuilder, type WbTeamShiftReportsQuery, type WbTeamShiftSalesQuery,
} from "@agency_hub_core/shared";

import type { AppContext } from "../../apps/runtime/src/bootstrap.ts";
import type { HumanAuthPrincipal } from "../../apps/runtime/src/services/auth.ts";
import { readTeamChatterStats } from "../../apps/runtime/src/services/chatter-stats.ts";
import { readAccountCurrentShift, readAccountShiftJournal } from "../../apps/runtime/src/services/own-shift-rows.ts";
import { listPageSummaries } from "../../apps/runtime/src/services/reporting.ts";
import { readTeamPeopleSummary, readTeamPersonShifts } from "../../apps/runtime/src/services/team-people-stats.ts";
import { readTeamShiftReports } from "../../apps/runtime/src/services/team-shift-reports.ts";
import { readTeamShiftSales, withWeeklyPace } from "../../apps/runtime/src/services/team-shift-sales.ts";
import { teamPagesFor } from "../../apps/runtime/src/services/teams.ts";
import { buildFromRows, inWbSnapshot } from "../../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../../apps/runtime/src/workboard/viewer.ts";
import { soldOf } from "../../apps/workboard/src/screens/team/personSales.ts";

/**
 * What the rows may not know is counted on the spot instead (`fromRowsOr`): the days before the sale rule, a ledger the
 * mirror does not follow. One question has one answer, whichever of the two gave it.
 */
interface Roads<Query, Answer> {
  builder: WbBuilder<Query, Answer | null>;
  count(app: AppContext, reader: HumanAuthPrincipal, query: Query, now: Date): Promise<Answer>;
  /** Without what tells the two apart by design; `counted` — the one counted on the spot, which may not have got to everything. */
  weighed?(answer: Answer, counted: Answer): unknown;
}

type Period = Pick<WbTeamShiftSalesQuery, "days" | "until" | "pageLabel">;

const DAY_MS = 86_400_000;
const onTheWire = (answer: unknown): unknown => JSON.parse(JSON.stringify(answer));

/** Every question asked is one the rows do answer. */
export async function sameByBoth<Query, Answer>(app: AppContext, { builder, count, weighed = (answer) => answer }: Roads<Query, Answer>, reader: HumanAuthPrincipal, asked: readonly Query[], now: Date) {
  const viewer = await wbViewerOf(app, reader);
  for (const query of asked) {
    const what = `${builder.operation} ${reader.user.username} ${reader.previewOwnerId ?? ""} ${JSON.stringify(query)}`;
    const built = await inWbSnapshot(app.db, (tx) => buildFromRows(tx, builder, query, viewer, now));
    expect(built?.value ?? null, what).not.toBeNull();
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      const counted = await count(app, reader, query, now);
      expect(onTheWire(weighed(built!.value!, counted)), what).toEqual(onTheWire(weighed(counted, counted)));
    } finally {
      vi.useRealTimers();
    }
  }
}

/** The periods the screens of the shifts have, up to today and before it, and the week by each page of the reader's. */
async function periodsOf(app: AppContext, reader: HumanAuthPrincipal, now: Date): Promise<Period[]> {
  const pages = await listPageSummaries(app, await teamPagesFor(app, reader));
  return [
    ...[1, 7, 31].map((days) => ({ days })),
    ...[1, 2, 3].map((back) => ({ days: 1, until: moscowDayOfMs(now.getTime() - back * DAY_MS) })),
    { days: 7, until: moscowDayOfMs(now.getTime() - 7 * DAY_MS) },
    ...pages.map((page) => ({ days: 7, pageLabel: page.label })),
  ];
}

export async function sameShiftSales(app: AppContext, reader: HumanAuthPrincipal, now: Date, asked: readonly WbTeamShiftSalesQuery[]) {
  await sameByBoth(app, {
    builder: teamShiftSalesBuilder,
    count: async (inApp, principal, query, at) =>
      withWeeklyPace(inApp, principal, query, await readTeamShiftSales(inApp, principal, { query, pageScope: await teamPagesFor(inApp, principal) }, at)),
    // Where a shift's numbers were taken from: the count takes a few anew, the rows have them all.
    weighed: (answer) => ({ ...answer, shifts: answer.shifts.map(({ quality: _from, ...shift }) => shift) }),
  }, reader, asked, now);
}

/** A period told alone (`PeriodAlone`) is the same period: it only stands beside nothing. */
async function sameAlone<Query extends object, Answer>(
  app: AppContext, builder: WbBuilder<Query, Answer | null>, bare: (answer: Answer) => unknown, reader: HumanAuthPrincipal, asked: readonly Query[], now: Date,
) {
  await sameByBoth<Query, Answer>(app, {
    builder: { ...builder, build: (rows, query, viewer, at) => builder.build(rows, { ...query, alone: true }, viewer, at) },
    count: async (inApp, principal, query, at) => {
      const viewer = await wbViewerOf(inApp, principal);
      return (await inWbSnapshot(inApp.db, (tx) => buildFromRows(tx, builder, query, viewer, at)))!.value!;
    },
    weighed: bare,
  }, reader, asked, now);
}

/** «Смены», «Отчёты» and the people of a period, to one reader. */
export async function sameTeamPeriods(app: AppContext, reader: HumanAuthPrincipal, now: Date) {
  const periods = await periodsOf(app, reader, now);
  await sameShiftSales(app, reader, now, periods);
  await sameAlone(app, teamShiftSalesBuilder, (answer) => ({ ...answer, previous: null, chatters: answer.chatters.map((one) => ({ ...one, previous: null })) }), reader, periods, now);
  await sameByBoth<WbTeamShiftReportsQuery, Awaited<ReturnType<typeof readTeamShiftReports>>>(app, {
    builder: teamShiftReportsBuilder,
    count: async (inApp, principal, query, at) => readTeamShiftReports(inApp, principal, { query, pageScope: await teamPagesFor(inApp, principal) }, at),
  }, reader, [...periods, { days: 7, only: "totals" }], now);
}

/** The same periods as «Команда» asks them. */
const daysOf = async (app: AppContext, reader: HumanAuthPrincipal, now: Date) => (await periodsOf(app, reader, now)).map(({ days, until, pageLabel }) => {
  const { from, to } = ownShiftsWindow({ days, until, now: now.getTime() });
  return { from, to, pageLabel };
});

export async function samePeopleSummary(app: AppContext, reader: HumanAuthPrincipal, now: Date) {
  const asked = await daysOf(app, reader, now);
  await sameByBoth(app, {
    builder: teamPeopleSummaryBuilder,
    count: async (inApp, principal, query) => readTeamPeopleSummary(inApp, principal, { query, pageScope: await teamPagesFor(inApp, principal) }),
    // The count takes the numbers of closed shifts from the job's table alone, and says none until it has them all.
    weighed: ({ team: { replyMedianSeconds: _median, unansweredAtEnd: _unanswered, ...team }, ...answer }) =>
      ({ ...answer, team, people: answer.people.map(({ quality: _numbers, ...person }) => person) }),
  }, reader, asked, now);
}

/** The cards of these logins; how many shifts' numbers the count had to compare. */
export async function samePersonShifts(app: AppContext, reader: HumanAuthPrincipal, now: Date, users: readonly number[]): Promise<number> {
  const periods = await daysOf(app, reader, now);
  let numbers = 0;
  await sameByBoth(app, {
    builder: teamPersonShiftsBuilder,
    count: async (inApp, principal, query) => {
      const card = await readTeamPersonShifts(inApp, principal, { query, pageScope: await teamPagesFor(inApp, principal) });
      numbers += card.shifts.filter((shift) => shift.quality.value !== null).length;
      return card;
    },
    // Where the numbers were taken from is not compared. The count takes those of two shifts anew, and says of the others,
    // and of their period, that they wait for the job's table: the rows have them all.
    weighed: ({ quality, shifts, ...card }, counted) => ({
      ...card,
      quality: counted.quality.status === "pending" ? "waits" : quality.value,
      shifts: shifts.map((shift, at) => ({ ...shift, quality: counted.shifts[at]?.quality.status === "pending" ? "waits" : shift.quality.value })),
    }),
  }, reader, users.flatMap((userId) => periods.map((period) => ({ userId, ...period }))), now);
  await samePersonSales(app, reader, now, users);
  return numbers;
}

/** «Продажи» of these people, by every login of theirs: the period of the rows, and Hub's statistics of the same days. */
async function samePersonSales(app: AppContext, reader: HumanAuthPrincipal, now: Date, users: readonly number[]) {
  const asked = [1, 7, 31].map((days) => ownShiftsWindow({ days, now: now.getTime() }));
  await sameByBoth(app, {
    builder: teamPersonSalesBuilder,
    count: async (inApp, principal, { userId, from, to }) => {
      const { days } = asked.find((one) => one.from === from)!;
      const { stats } = await readTeamChatterStats(inApp, principal, { query: { days, until: to, userId }, pageScope: await teamPagesFor(inApp, principal) });
      return stats?.user.userId === userId ? soldOf(stats, { from, to }) : { shifts: 0, sales: [], fans: { written: 0, paid: 0 } };
    },
    // The fans are the shifts' numbers', which leave out what no fan saw.
    weighed: ({ shifts, sales }) => ({ shifts, sales: sales.map((sale) => JSON.stringify([sale.pageLabel, sale.platform, sale.fanName, sale.kind, sale.netMills])).sort() }),
  }, reader, users.flatMap((userId) => asked.map(({ from, to }) => ({ userId, from, to, alone: true as const }))), now);
}

export async function sameOwnShifts(app: AppContext, reader: HumanAuthPrincipal, now: Date, asked: readonly AccountShiftsQuery[]) {
  await sameByBoth(app, { builder: accountShiftJournalBuilder, count: readAccountShiftJournal }, reader, asked, now);
  await sameAlone(app, accountShiftJournalBuilder, ({ stats, previous: _before, ...answer }) => ({ ...answer, stats: { ...stats, previous: null } }), reader, asked, now);
  await sameByBoth<Record<never, never>, Awaited<ReturnType<typeof readAccountCurrentShift>>>(app, {
    builder: accountCurrentShiftBuilder, count: (inApp, principal, _query, at) => readAccountCurrentShift(inApp, principal, at),
  }, reader, [{}], now);
}
