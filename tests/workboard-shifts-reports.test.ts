import { describe, expect, it } from "vitest";

import type { ShiftReportNote } from "../packages/contracts/src/index.ts";
import { placeNotes, type NoteRow } from "../apps/workboard/src/shared/reportNotes.ts";

// «Смены» count a shift's sales by the rule «чья продажа»; people are paid by the day's report. Hub says per person
// and report day what stands between the two (`shiftReportNotes`); here a day's note finds its row — the day's last
// shift. Invented people and amounts.

const msk = (at: string) => new Date(`${at.replace(" ", "T")}:00+03:00`).toISOString();

function row(userId: number | null, from: string, to: string, ongoing = false): NoteRow {
  return { key: `${userId ?? "me"}:${msk(from)}`, userId, startedAt: msk(from), endedAt: msk(to), ongoing };
}

function note(userIds: number[], reportDate: string, extra: Partial<ShiftReportNote> = {}): ShiftReportNote {
  return { userIds, reportDate, unreported: { count: 0, mills: 0, sales: [] }, byWordsMills: 0, postApartMills: 0, sumOnlyMills: null, ...extra };
}

describe("the row a day's note stands under", () => {
  it("the last shift of the person's report day, whichever of their logins worked it", () => {
    const morning = row(11, "2026-11-10 08:00", "2026-11-10 12:00");
    const evening = row(12, "2026-11-10 18:00", "2026-11-10 23:00");
    const other = row(21, "2026-11-10 09:00", "2026-11-10 17:00");
    const day = note([11, 12], "2026-11-10", { byWordsMills: 12_000 });
    expect([...placeNotes([evening, other, morning], [day])]).toEqual([[evening.key, { note: day, ofDay: true }]]);
    expect([...placeNotes([other, morning], [day])]).toEqual([[morning.key, { note: day, ofDay: false }]]);
    // None of the day's shifts is on the screen («Мои смены» of someone else, a page filter): no row, no note.
    expect(placeNotes([other], [day]).size).toBe(0);
  });

  it("a night is the day the ledger reports it on; a day with a shift still going says nothing yet", () => {
    const night = row(21, "2026-11-10 23:00", "2026-11-11 07:00");
    const wednesday = note([21], "2026-11-11", { postApartMills: 5_000 });
    expect([...placeNotes([night], [wednesday])]).toEqual([[night.key, { note: wednesday, ofDay: false }]]);
    expect(placeNotes([night], [note([21], "2026-11-10", { postApartMills: 5_000 })]).size).toBe(0);
    const going = row(21, "2026-11-11 08:00", "2026-11-11 12:00", true);
    expect(placeNotes([night, going], [wednesday]).size).toBe(0);
  });

  it("on a person's own screen every note is theirs: the rows name no login", () => {
    const first = row(null, "2026-11-10 10:00", "2026-11-10 13:00");
    const second = row(null, "2026-11-10 15:00", "2026-11-10 21:00");
    const day = note([11, 12], "2026-11-10", { byWordsMills: 12_000 });
    expect([...placeNotes([first, second], [day])]).toEqual([[second.key, { note: day, ofDay: true }]]);
  });

  it("the ledger not answering is no line at all", () => {
    expect(placeNotes([row(11, "2026-11-10 10:00", "2026-11-10 18:00")], null).size).toBe(0);
  });
});
