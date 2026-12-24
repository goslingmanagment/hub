import { joinedPotShares, moscowDayOfMs, potContentHash, WB_CUSTOM_BOARD_KEY, WB_CUSTOM_LIVE_DAY } from "@agency_hub_core/shared";

import type { DemoRequest } from "../core.ts";
import { demoUserByRole } from "../world.ts";
import { accountReports } from "./account-shift-reports.ts";
import { DEMO_OWN_SHARES, potsHandlers } from "./pots.ts";
import { readerOf } from "./rows-waiting.ts";
import { answerOf, pageIdOf, type DemoRows } from "./rows.ts";
import { demoPersonPay, teamLedgerHandlers } from "./team-ledger.ts";
import { teamQuestionsHandlers } from "./team-questions.ts";
import { teamReportsHandlers } from "./team-reports.ts";
import { DEMO_RULE_FROM_DAYS, addDays } from "./team-world.ts";
import { DEMO_CUSTOMS_AGENT, demoCustomPages, demoCustomsSeen, wbCustomsHandlers } from "./wb-customs.ts";

/** The rows of «Кастомы», «Общаки» and «Выплаты», of the demo's own answers to them, and of the person's own share and pay. */

const AGENT_KEY = 1;
const agentKeyOf = (name: string | null) => (name === DEMO_CUSTOMS_AGENT ? AGENT_KEY : null);
const onPage = (label: string | null) => (label === null ? {} : { p: pageIdOf(label) });

/** The ledger's numbers are kept in micro-dollars. */
const micros = (mills: number) => mills * 1000;

/** The months the demo's ledger accrues in, whole, the current one last. */
function monthsOf(request: DemoRequest): { from: string; to: string }[] {
  const today = moscowDayOfMs(request.now.getTime());
  const { accrualFrom } = answerOf(teamLedgerHandlers, "teamLedgerPayouts", request, { from: today, to: today })!;
  const months: { from: string; to: string }[] = [];
  for (let from = `${accrualFrom.slice(0, 7)}-01`; from <= today;) {
    const next = `${addDays(from, 31).slice(0, 7)}-01`;
    months.push({ from, to: addDays(next, -1) });
    from = next;
  }
  return months;
}

/** The person's own lines of the page pots of their first two pages, and what of the second is still to come. */
function ownPots(request: DemoRequest): ReturnType<NonNullable<DemoRows["pot"]>> {
  const today = moscowDayOfMs(request.now.getTime());
  const pots = demoUserByRole(request.role).pages.slice(0, DEMO_OWN_SHARES.length).map((label, index) => ({ id: index + 1, label, ...DEMO_OWN_SHARES[index]! }));
  return [
    { i: "all", x: { part: "all", potsFrom: addDays(today, -20), ids: pots.map((pot) => pot.id) } },
    ...pots.map(({ id, label, balanceMills, pendingMills }) => ({
      i: String(id), x: { part: "pot" as const, code: `page-${label}`, name: `Общак ${label}`, pageLabels: [label], chargeOutstandingMills: 0, balanceMills, mine: { today: true, pendingMills } },
    })),
    ...pots.flatMap(({ id, lines }) => [...new Set(lines.map((line) => line.back))].map((back) => {
      const day = addDays(today, -back);
      const share = joinedPotShares(lines.filter((line) => line.back === back)
        .map(({ baseMills, totalMills, split }) => ({ mineMills: baseMills, distributedMills: totalMills, distributions: 1, lastSplit: split, lastFormula: "equal" as const })));
      return { i: `${id}:${day}`, d: day, x: { part: "day" as const, potId: id, mine: share } };
    })),
  ];
}

/** «Мои деньги»: the same book the owner sees in «Выплаты» (team-ledger.ts), a month a row. `pay-off` — they may not see it. */
function ownPay(request: DemoRequest, months: readonly { from: string; to: string }[]): ReturnType<NonNullable<DemoRows["ledgerPay"]>> {
  const user = demoUserByRole(request.role);
  const person = readerOf(request);
  if (request.scenario === "pay-off" || person === null) return [];
  // The demo book already includes these earnings. Leave the latest distribution unbooked.
  const today = moscowDayOfMs(request.now.getTime());
  const fromPots = DEMO_OWN_SHARES.flatMap(({ lines }, index) => lines.filter((line) => line.earnedMills > 0 && user.pages[index] !== undefined)
    .map((line) => ({ date: addDays(today, -line.back), code: `page-${user.pages[index]}`, earnedMills: line.earnedMills })));
  return months.flatMap((month) => {
    const pay = demoPersonPay(user.username, month.from, month.to, request.now);
    if (pay === null) return [];
    const left = new Map<string, number>();
    for (const day of pay.days) left.set(day.date, (left.get(day.date) ?? 0) + day.amountMills);
    const potPay = fromPots.flatMap(({ date, code, earnedMills }) => {
      const rest = left.get(date) ?? 0;
      if (rest < earnedMills) return [];
      left.set(date, rest - earnedMills);
      return [{ date, code, distributions: 1, amountMicros: micros(earnedMills) }];
    });
    const { balanceMills, oldestUnpaidDate, lastPayout, reportsFrom, checks, deductions } = pay;
    return [{
      i: `${person.id}/${month.from.slice(0, 7)}`,
      x: {
        own: {
          days: pay.days.map((day) => ({ date: day.date, amountMicros: micros(day.amountMills), paidMicros: micros(day.paidMills), unpaidMicros: micros(day.unpaidMills) })),
          potPay,
          payouts: pay.payouts.map(({ date, amountMills }) => ({ date, amountMicros: micros(amountMills) })),
          now: month !== months.at(-1) ? null : {
            balanceMicros: micros(balanceMills), oldestUnpaidDate, reportsFrom: reportsFrom ?? "", debtsRebuiltAt: checks.lastRebuildAt,
            lastPayout: lastPayout && { date: lastPayout.date, amountMicros: micros(lastPayout.amountMills) },
            deductions: deductions.map(({ eventId, kind, date, reportDate, fanName, amountMills, waivedMills, state }) => ({
              eventId, kind, date, reportDate, fanName: fanName ?? "", amountMicros: micros(amountMills), waivedMicros: micros(waivedMills), state, open: state === "open",
            })),
          },
        },
      },
    }];
  });
}

const REPORT_DAYS = 62;

/** The person's own reports a day, as «Мои смены» shows them. */
function ownReports(request: DemoRequest): ReturnType<NonNullable<DemoRows["ledgerReport"]>> {
  const person = readerOf(request);
  if (person === null || request.scenario === "today-empty") return [];
  const today = moscowDayOfMs(request.now.getTime());
  const { reports } = answerOf({ accountReports }, "accountReports", request, { from: addDays(today, 1 - REPORT_DAYS), to: today })!;
  return [...new Set(reports.map((report) => report.reportDate))].map((day) => {
    const own = reports.filter((report) => report.reportDate === day);
    const posted = own.filter((report) => report.source !== "draft");
    return { i: `${day}:${person.id}`, d: day, x: { own, payBaseMills: posted.length === 0 ? null : posted.reduce((sum, report) => sum + report.totalMills, 0) } };
  });
}

export const moneyRows: DemoRows = {
  custom: (request) => demoCustomsSeen(request).map(({ detail, fanName, steps }) => {
    const {
      id, code: _code, stateWord: _word, overdueDays: _overdue, dueLeftDays: _left, burning: _burning, reason: _reason, timer: _timer, card, ...order
    } = detail.order;
    const ended = order.state === "closed" || order.state === "cancelled";
    return {
      i: String(id), ...onPage(order.pageLabel), d: ended ? moscowDayOfMs(Date.parse(order.stateAt)) : WB_CUSTOM_LIVE_DAY,
      x: {
        ...order, firstPaidAt: detail.payments.map((payment) => payment.at).sort()[0] ?? null, volume: card.duration ?? null, fanName,
        changes: steps.map(({ actor, ...step }) => ({ ...step, agentKeyId: agentKeyOf(actor) })),
      },
    };
  }),

  customDetail: (request) => demoCustomsSeen(request).map(({ detail: { order, actions: _actions, serverNow: _now, history, ...detail } }) => ({
    i: String(order.id), ...onPage(order.pageLabel),
    x: { ...detail, conversationRef: detail.conversationRef ?? null, card: order.card, history: history.map((item) => ({ ...item, agentKeyId: agentKeyOf(item.actor) })) },
  })),

  customBoard: (request) => {
    const { verified, viewer } = answerOf(wbCustomsHandlers, "customOrdersBoard", request)!;
    return [{
      i: WB_CUSTOM_BOARD_KEY,
      x: { readerAt: verified.readerAt, nightlyAt: verified.nightlyAt, name: viewer.name, ...demoCustomPages(request), agents: { [AGENT_KEY]: DEMO_CUSTOMS_AGENT } },
    }];
  },

  finding: (request) => {
    const { findings, dismissedByAgent } = answerOf(wbCustomsHandlers, "customFindingsList", request)!;
    return [...findings, ...dismissedByAgent].map(({ id, resolvedByAgent, ...finding }) => ({
      i: String(id), ...onPage(finding.pageLabel), x: { ...finding, resolvedByKeyId: agentKeyOf(resolvedByAgent) },
    }));
  },

  pot: (request) => {
    if (request.role !== "owner") return ownPots(request);
    const { potsFrom, pots, unrouted, models, people, legacyArchive } = answerOf(potsHandlers, "potsList", request)!;
    const today = moscowDayOfMs(request.now.getTime());
    const detailOf = (id: number, day: string) => answerOf(potsHandlers, "potDetail", request, { day }, { potId: String(id) })!;
    return [
      { i: "all", x: { part: "all" as const, potsFrom, ids: pots.map((pot) => pot.id), owner: { unrouted, models, people, legacyArchive } } },
      ...pots.flatMap((pot) => {
        const { sales, distributions, charges } = detailOf(pot.id, today);
        const free = sales.flatMap((sale) => (sale.remainingBaseMills > 0 && !sale.chargebackHeld ? [{ transactionId: sale.transactionId, baseMills: sale.remainingBaseMills }] : []));
        const participantsOn = (potId: number, day: string) => {
          const codes = detailOf(potId, day).activeParticipants;
          return { day, codes, contentHash: potContentHash({ potId, day, sales: free, participants: codes }) };
        };
        const days = [...new Set([...sales, ...distributions].map((one) => one.day))].sort();
        // A distribution may be posted from the first day whose sale waits for one.
        const postable = [today];
        const first = sales.find((sale) => sale.remainingBaseMills > 0)?.day ?? today;
        while (postable[0]! > first) postable.unshift(addDays(postable[0]!, -1));
        return [
          {
            i: String(pot.id),
            x: {
              part: "pot" as const, code: pot.code, name: pot.name, pageLabels: pot.pageLabels, chargeOutstandingMills: pot.outstandingChargeMills, balanceMills: null, mine: null,
              owner: { pot, days, participants: postable.map((day) => participantsOn(pot.id, day)), charges },
            },
          },
          ...days.map((day) => ({
            i: `${pot.id}:${day}`,
            x: {
              part: "day" as const, potId: pot.id, mine: null,
              owner: { sales: sales.filter((sale) => sale.day === day), distributions: distributions.filter((one) => one.day === day) },
            },
          })),
        ];
      }),
    ];
  },

  ledgerPay: (request) => {
    const months = monthsOf({ ...request, role: "owner" });
    // Before the accruals began there was nothing, and the ledger says so.
    const mirrored = { i: "mirrored", x: { mirrored: { from: addDays(moscowDayOfMs(request.now.getTime()), -DEMO_RULE_FROM_DAYS), to: months.at(-1)!.to } } };
    if (request.role !== "owner") return [mirrored, ...ownPay(request, months)];
    return [
      mirrored,
      ...months.map((month, index) => {
        const pay = answerOf(teamLedgerHandlers, "teamLedgerPayouts", request, month)!;
        return {
          i: month.from.slice(0, 7),
          x: {
            everyone: {
              people: pay.people.map(({ slug, days }) => ({
                slug,
                days: days.map(({ amountMills, ...day }) => ({ ...day, amountMicros: micros(amountMills) })),
                payouts: demoPersonPay(slug, month.from, month.to, request.now)!.payouts.map(({ date, amountMills }) => ({ date, amountMicros: micros(amountMills) })),
              })),
              now: index < months.length - 1 ? null : {
                accrualFrom: pay.accrualFrom, factsFrom: pay.factsFrom, reportsFrom: pay.reportsFrom, termsHubFrom: pay.termsHubFrom, basisHubFrom: pay.basisHubFrom,
                sheetsCollectedAt: pay.checks.lastSheetsCollectAt, debtsRebuiltAt: pay.checks.lastRebuildAt,
                people: pay.people.map(({ days: _days, accruedMills: _accrued, paidMills: _paid, ...person }) => person),
              },
            },
          },
        };
      }),
    ];
  },

  ledgerReport: (request) => {
    if (request.role !== "owner") return ownReports(request);
    const answers = monthsOf(request).map((month) => answerOf(teamReportsHandlers, "teamLedgerReports", request, month)!);
    const reports = answers.flatMap((answer) => answer.reports);
    const posts = answers.flatMap((answer) => answer.posts);
    return [...new Set([...reports, ...posts].map((one) => one.reportDate!))].map((day) => ({
      i: day, d: day,
      // Every report of the demo names its person, so no day tells another who somebody is.
      x: {
        everyone: {
          reports: reports.filter((report) => report.reportDate === day).map((report) => ({ ...report, named: true })),
          posts: posts.filter((post) => post.reportDate === day), logins: [],
        },
      },
    }));
  },

  ledgerQuestion: (request) => {
    const asked = answerOf(teamQuestionsHandlers, "teamLedgerQuestions", request);
    return asked === null ? [] : [{ i: "open", x: { questions: { owner: asked.owner, chatters: asked.chatters } } }];
  },
};
