import { moscowDayOfMs, reversalContentHash, type WbPersonOwn } from "@agency_hub_core/shared";

import type { DemoRequest } from "../core.ts";
import { DEMO_USERS } from "../world.ts";
import { askHandlers } from "./asks.ts";
import { mattersHandlers } from "./matters.ts";
import { peopleHandlers } from "./people.ts";
import { personStartHandlers } from "./person-start.ts";
import { reversalDeductionsHandlers } from "./reversal-deductions.ts";
import { answerOf, pageIdOf, type DemoRows } from "./rows.ts";
import { saleClaimHandlers } from "./sale-claims.ts";
import { shellHandlers } from "./shell.ts";
import { teamsHandlers } from "./teams.ts";
import { wbHeldHandlers } from "./wb-admin.ts";
import { workboardLiveHandlers } from "./workboard-live.ts";

/** The rows of «Ждут вас», «Команда», «График» and «Начало», of the demo's own answers to them. */

const peopleOf = (request: DemoRequest) => answerOf(peopleHandlers, "teamPeople", request)!.people;

/** The person behind the reader's login; null — nobody's. */
export function readerOf(request: DemoRequest) {
  const { user } = answerOf(shellHandlers, "me", request)!;
  return peopleOf(request).find((person) => person.logins.some((login) => login.userId === user.id)) ?? null;
}

function ownOf(request: DemoRequest): WbPersonOwn {
  const { start, payoutDetails, submitsShift } = answerOf(personStartHandlers, "accountStart", request)!;
  const { models, records } = answerOf(teamsHandlers, "teamRoles", request)!;
  const { hasOwnShifts: hasShifts } = answerOf(workboardLiveHandlers, "workboardNav", request)!;
  return { start, payoutWrittenAt: payoutDetails?.updatedAt ?? null, submitsShift, hasShifts, teams: { models, records } };
}

export const waitingRows: DemoRows = {
  person: (request) => {
    const reader = readerOf(request);
    return peopleOf(request).map(({ id, logins, telegram: _t, agentKeys: _k, rights: _r, onboarding: _o, note: _n, importNotes: _i, openProposals: _p, ...person }) => ({
      i: String(id),
      x: {
        ...person,
        logins: logins.map(({ lastSeenAt, ...login }) => ({ ...login, ...(lastSeenAt === null ? {} : { seenAt: lastSeenAt }) })),
        ...(id === reader?.id ? { own: ownOf(request) } : {}),
      },
    }));
  },

  matter: (request) => answerOf(mattersHandlers, "mattersList", request)!.matters.map(({ id, kind, title, object, pageLabels, owner, money, evidence, link, openedAt }) => ({
    i: String(id), ...(owner.kind === "user" ? { u: owner.userId } : {}),
    x: { kind, title, object, pages: pageLabels.map((label) => ({ id: pageIdOf(label), label })), owner, unled: false, money, evidence, link, openedAt },
  })),

  matterCheck: (request) => answerOf(mattersHandlers, "mattersList", request)!.kinds.flatMap(({ kind, checked }) => (checked === "not_mirrored" ? [] : [{
    i: kind, x: { checked: checked === "yes", applicable: true, role: request.role === "owner" && kind !== "send.held" ? "owner" as const : "team_lead" as const },
  }])),

  waitingOrders: (request) => {
    const { customOrders } = answerOf(mattersHandlers, "mattersWaiting", request)!;
    const page = answerOf(shellHandlers, "me", request)!.user.assignedPages[0];
    return customOrders === 0 || page === undefined ? [] : [{ i: String(page.id), p: page.id, x: { orders: customOrders } }];
  },

  question: (request) => {
    const people = answerOf(peopleHandlers, "teamPeople", { ...request, role: "owner" })!.people;
    const swapOf = ({ canRevoke: _, ...swap }: Pick<NonNullable<typeof swaps[number]>, "date" | "pages" | "start" | "end" | "absent" | "cover" | "approved" | "revoked" | "canRevoke">) =>
      ({ ...swap, pageIds: swap.pages.map(pageIdOf) });
    const { questions } = answerOf(askHandlers, "teamQuestions", request)!;
    const { swaps } = answerOf(askHandlers, "teamSwaps", request)!;
    const read = questions.map(({ id, canAnswer: _a, mine: _m, decider, swap, ...ask }) => {
      const lead = decider.kind === "owner" ? null : DEMO_USERS.find((user) => user.name === decider.name)!;
      return {
        i: String(id), p: pageIdOf(ask.pageLabel), u: ask.asker.userId,
        x: {
          ask: {
            ...ask, askedOf: lead && { userId: lead.id, name: lead.name },
            decider: lead && { personId: people.find((person) => person.logins.some((login) => login.userId === lead.id))!.id, name: lead.name },
            coverPersonId: swap === null ? null : people.find((person) => person.code === swap.cover.code)?.id ?? null,
          },
          swap: swap && swapOf(swap),
        },
      };
    });
    // Of a question that is not theirs a team reads the swap alone.
    const alone = swaps.filter((swap) => !questions.some((question) => question.id === swap.questionId))
      .map(({ questionId, ...swap }) => ({ i: String(questionId), p: pageIdOf(swap.pages[0]!), x: { ask: null, swap: swapOf(swap) } }));
    return [...read, ...alone];
  },

  heldSend: (request) => (answerOf(wbHeldHandlers, "clientSendCustodyList", request, { state: "held", limit: "100", offset: "0" })?.items ?? [])
    .map(({ attemptId, userId, state: _s, resolution: _r, ...send }) => ({ i: attemptId, p: pageIdOf(send.pageLabel), u: userId, x: send })),

  moneyTask: (request) => {
    const reports = answerOf(saleClaimHandlers, "offPlatformPending", request)?.reports ?? [];
    const decisions = answerOf(saleClaimHandlers, "saleDecisionsUnlinked", request)?.decisions ?? [];
    const events = answerOf(reversalDeductionsHandlers, "reversalDeductionsQueue", request, { state: "all" })?.events ?? [];
    const nobody = answerOf(saleClaimHandlers, "saleNobody", request);
    return [
      ...reports.map((report) => ({ i: `off:${report.shiftId}`, x: { task: "off" as const, report } })),
      ...decisions.map((decision) => ({ i: `dec:${decision.id}`, x: { task: "dec" as const, from: null, decision } })),
      ...events.map((event) => ({
        i: `rev:${event.reversalId}`,
        x: {
          task: "rev" as const, event: { ...event, targets: event.targets.map((target) => ({ ...target, quote: null })) },
          deducted: event.targets.flatMap((target) => (target.activeDeductionId === null || target.personCode === null ? [] : [target.personCode])),
          contentHash: reversalContentHash(event),
        },
      })),
      ...(nobody === null ? [] : [
        ...nobody.sales.map((sale) => ({ i: `nobody:${sale.transactionId}`, x: { task: "nobody" as const, day: moscowDayOfMs(Date.parse(sale.occurredAt)), sale } })),
        ...nobody.waitingDecisions.map((decision) => ({ i: `wait:${decision.decisionId}`, x: { task: "wait" as const, decision } })),
        { i: "to", x: { task: "to" as const, people: nobody.candidates } },
      ]),
    ];
  },
};
