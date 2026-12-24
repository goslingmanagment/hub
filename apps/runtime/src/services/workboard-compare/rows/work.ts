import { workFromRows, type ComputedWork, type WbBuilder } from "@agency_hub_core/shared";

import { readPeopleWorkViews } from "../../chatter-shifts.ts";
import { teamPagesFor } from "../../teams.ts";
import { rowsCheck, type RowsAsk } from "./check.ts";

const DAY_MS = 86_400_000;

interface Window { from: number; to: number }
type Piece = { userId: number; username: string; work: string };

const byKey = (map: ReadonlyMap<string, number>) => [...map].sort(([a], [b]) => a.localeCompare(b));

/** A piece whole, its maps by key; what it would come to closed now is the person's own to see. */
const wordsOf = ({ ifClosedNow: _own, pages, messages, salesSince, ...work }: ComputedWork) =>
  JSON.stringify([Object.entries(work).sort(([a], [b]) => a.localeCompare(b)), byKey(pages), byKey(messages), byKey(salesSince)]);

/** The pieces that begin in the window. */
const piecesBuilder: WbBuilder<Window, Piece[]> = {
  operation: "work",
  build: (rows, window, viewer, now) => workFromRows(rows, { ...window, now: now.getTime(), pages: viewer.pages })
    .flatMap(({ userId, username, work }) => (work.startedAt >= window.from ? [{ userId, username, work: wordsOf(work) }] : [])),
};

/** The rows of a person's work against the plain count from the minutes. */
export const workCheck = rowsCheck({
  builder: piecesBuilder,
  questions: ({ days, now }) => [{ from: Date.parse(`${days.at(-1)!}T00:00:00+03:00`), to: now.getTime() }],
  old: async (app, principal, window, now) => {
    // A day more before it: a piece the window's start cuts is not the one compared.
    const { scoped } = await readPeopleWorkViews(app.db, {
      from: new Date(window.from - DAY_MS), to: new Date(window.to), now, scope: await teamPagesFor(app, principal) ?? "all",
    });
    return [...scoped].flatMap(([userId, person]) => person.work
      .flatMap((work) => (work.startedAt >= window.from ? [{ userId, username: person.username, work: wordsOf(work) }] : [])));
  },
});

/** The asked days as windows of `length` days, the newest first: a read takes no more at once. */
export function windowsOf({ days, now }: Pick<RowsAsk, "days" | "now">, length: number): { from: string; to: string }[] {
  const windows = [];
  for (let at = 0; at < days.length; at += length) {
    const to = at === 0 ? now.toISOString() : `${days[at - 1]!}T00:00:00+03:00`;
    windows.push({ from: `${days[Math.min(at + length, days.length) - 1]!}T00:00:00+03:00`, to });
  }
  return windows;
}
