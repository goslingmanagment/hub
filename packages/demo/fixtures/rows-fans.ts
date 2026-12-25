import type { FanPulseRow } from "@agency_hub_core/contracts";
import { pulsePriority, pulseQueueCounts, type WbPulseLine } from "@agency_hub_core/shared";

import type { DemoRequest } from "../core.ts";
import { demoContact, fanPulseHandlers } from "./fan-pulse.ts";
import { fanSourceHandlers } from "./fan-sources.ts";
import { answerOf, pageIdOf, type DemoRows } from "./rows.ts";
import { shellHandlers } from "./shell.ts";

/** The rows of «Реактивация» and its sources, of the demo's own answers to them. */

/** Each page of the reader's «Пульс» with everyone on it. */
const boardsOf = (request: DemoRequest) => answerOf(fanPulseHandlers, "fanPulsePages", request)!.pages.map(({ pageLabel, standing }) => ({
  id: pageIdOf(pageLabel), pageLabel, standing: standing!, list: answerOf(fanPulseHandlers, "fanPulseList", request, {}, { pageLabel })!,
}));

/** What the row decided of the priority the demo gives: the rest of it is the minute's. */
function scoreOf({ priority, seenAt, ...fan }: FanPulseRow, now: Date): number {
  if (fan.shift) return 0; // A shift is ordered directly from the facts of each chat.
  const base = 10_000;
  return priority + base - pulsePriority({ ...fan, score: base }, seenAt, now.getTime());
}

/** Each source of the reader's with its board. */
const sourcesOf = (request: DemoRequest) => answerOf(fanSourceHandlers, "fanSources", request)!.sources.map(({ binding, ...source }) => ({
  binding, source, page: pageIdOf(source.pageLabel), board: answerOf(fanSourceHandlers, "fanSourceList", request, {}, { binding: String(binding) })!,
}));

export const fansRows: DemoRows = {
  pulse: (request) => boardsOf(request).flatMap(({ id, pageLabel, list }) => {
    const members = list.rows.map(({ member }) => member).join();
    const { messages } = answerOf(fanPulseHandlers, "fanPulsePreviews", request, { members }, { pageLabel })!;
    const last = new Map(messages.map(({ member, conversation: _, ...line }): [number, WbPulseLine] => [member, line]));
    return list.rows.map((row) => {
      const { rank: _r, seenAt: _s, priority: _p, contact = null, otherContact = null, ...fan } = row;
      return {
        i: `${id}:${row.member}`, p: id,
        x: { ...fan, contact, otherContact, reading: demoContact(row, pageLabel, request.role), score: scoreOf(row, request.now), last: last.get(row.member) ?? null },
      };
    });
  }),

  presence: (request) => boardsOf(request).map(({ id, list }) => ({
    i: String(id), p: id, x: Object.fromEntries(list.rows.flatMap(({ member, seenAt }) => (seenAt === null ? [] : [[member, seenAt]]))),
  })),

  pulsePage: (request) => boardsOf(request).map(({ id, standing: { asOf: _, ...standing }, list }) => {
    // What the team's own messages came to is no row's: Hub counts it when it is asked.
    const { reach: _reach, ...calibration } = list.calibration!;
    return { i: String(id), p: id, x: { ...standing, counts: pulseQueueCounts(list.rows, request.now.getTime()), skipped: { active: [], legacy: [] }, calibration } };
  }),

  source: (request) => sourcesOf(request).map(({ binding, source, page }) => ({ i: String(binding), p: page, x: source })),

  sourceSync: (request) => sourcesOf(request).map(({ binding, page, board: { chatReady, walkedAt, roster, dialogs, rows } }) => ({
    i: String(binding), p: page,
    x: { chatReady, walkedAt, roster, dialogs, online: Object.fromEntries(rows.flatMap(({ id, online }) => (online === null ? [] : [[id, online]]))) },
  })),

  sourceFan: (request) => sourcesOf(request).flatMap(({ binding, page, board }) =>
    board.rows.map(({ online: _, ...row }) => ({ i: `${binding}:${row.id}`, p: page, x: row }))),

  sourceView: (request) => sourcesOf(request).map(({ binding, page, board }) => ({
    i: `${binding}:${answerOf(shellHandlers, "me", request)!.user.id}`, p: page, x: board.view,
  })),
};
