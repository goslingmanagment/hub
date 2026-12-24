import { describe, expect, it } from "vitest";

import { reportCardRowFor, type ReportCardRow } from "../apps/runtime/src/services/shift-report-row.ts";

// A report's card is one row for every reader: what each is told of it is cut on its way out. A draft's sum is its person's
// alone; a page not given, a sale not seen and a word not meant for the reader must not come with the list.

const at = (text: string) => new Date(`2026-12-20T${text}:00+03:00`);
const PAGES = [[10, "mia-1", "mia"], [11, "eva-1", "eva"], [12, "zoe-1", "zoe"]] as const;
const line = (transactionId: number, pageLabel: string, amountMills: number, over: object = {}) => ({
  transactionId, pageLabel, occurredAt: at("16:00").toISOString(), amountMills, kind: "ppv", group: "mine" as const, statement: null, rule: { home: "own_shift" }, ...over,
});
const SHIFT = {
  id: 50, userId: 3, state: "closed", startedAt: at("12:00"), endedAt: at("20:00"), workedMinutes: 480, reportDate: "2026-12-20", pauses: [], mergedInto: null,
  pages: ["mia-1", "eva-1"].map((pageLabel) => ({ pageLabel, activeMinutes: 100, messages: 10, salesFrom: "12:00" })),
};
const HANDED = {
  handin: { state: "submitted", phase: "counted", reportDate: "2026-12-20", comment: "", modelComments: { mia: "Of mia's fan", eva: "Of eva's fan" }, postCopiedAt: null },
  version: {
    version: 1, submittedAt: at("20:10"), door: "workboard", totalMills: 95_000, pages: [{ pageLabel: "mia-1", platform: "fansly", amountMills: 30_000 }, { pageLabel: "eva-1", platform: "fansly", amountMills: 50_000 }],
    // Fifteen more were said to have come past the platform; a nobody's sale lies near.
    lines: [line(1, "mia-1", 30_000), line(2, "eva-1", 50_000), line(3, "mia-1", 0, { group: "near", rule: { home: "nobody" } })],
  },
};

/** The shift's card; nothing handed in, the person's draft came to eighty. */
const cardRow = (over: object = {}) => ({
  userIds: [3, 4], person: { submitsShiftSince: new Date("2026-12-01T00:00:00Z") },
  listed: {
    shift: SHIFT, name: "Anna", handin: null, version: null, candidate: null, ownerChanges: 0, fans: new Map([[1, { name: "Tex" }], [2, { name: "Rob" }]]), copied: [], draftTotalMills: 80_000,
    catalog: {
      idOf: new Map(PAGES.map(([id, label]) => [label, id])), labelOf: new Map(PAGES.map(([id, label]) => [id, label])),
      info: new Map(PAGES.map(([, label, model]) => [label, { platform: "fansly", modelSlug: model, modelName: model }])),
    },
    own: { shift: { shiftId: 50, startedAt: SHIFT.startedAt.toISOString(), endedAt: SHIFT.endedAt.toISOString(), words: "", ongoing: false, phase: "draft", count: 2, mills: 80_000 }, arriving: { count: 1, mills: 5_000 } },
    ...over,
  },
}) as unknown as ReportCardRow;

/** `given` — their own pages, `seen` — those of their teams; null — every page. */
const reader = (userId: number, role: "owner" | "team_lead" | "chatter", given: number[] | null, seen = given) => ({
  userId, role, owner: role === "owner", ownLogins: new Set([userId]), assignedPages: given && new Set(given), pages: seen && new Set(seen),
});
const READERS = {
  owner: reader(1, "owner", null), lead: reader(2, "team_lead", [10]), anna: reader(3, "chatter", [10, 11]), annaSecond: reader(4, "chatter", [], [10, 11]),
  colleague: reader(5, "chatter", [10]), teammate: reader(6, "chatter", [12], [11, 12]), stranger: reader(7, "chatter", [12]),
};
const read = (row: ReportCardRow) => Object.fromEntries(Object.entries(READERS).map(([name, viewer]) => [name, reportCardRowFor(row, viewer)])) as
  Record<keyof typeof READERS, ReturnType<typeof reportCardRowFor>>;

describe("a report's card", () => {
  it("tells a draft's sum, and what waits for the next shift, to its person by any login and to nobody else", () => {
    const { anna, annaSecond, ...others } = read(cardRow());
    for (const own of [anna, annaSecond]) {
      expect(own).toMatchObject({ item: { draftTotalMills: 80_000 }, card: { own: true, draftTotalMills: 80_000 }, own: { arriving: { mills: 5_000 } } });
    }
    for (const [name, one] of Object.entries(others)) {
      expect(one.own, name).toBeNull();
      expect(JSON.stringify(one), name).not.toMatch(/80000|5000/);
    }
    // Reopened it is the person's to finish: the list has the draft beside the report counted before.
    const reopened = read(cardRow({ ...HANDED, handin: { ...HANDED.handin, state: "open", phase: "fixing" } }));
    expect([reopened.anna.item?.draftTotalMills, reopened.owner.item?.draftTotalMills, read(cardRow(HANDED)).anna.item?.draftTotalMills]).toEqual([80_000, null, null]);
  });

  it("is whole for the owner and its person, and cut to the pages of anyone else", () => {
    const seen = read(cardRow(HANDED));
    const sums = ({ item, card }: ReturnType<typeof reportCardRowFor>) => [item?.totalMills ?? null, card?.handed?.totalMills ?? null, card?.pages ?? null, card?.handed?.sales.map((sale) => sale.fanName) ?? null];
    expect(sums(seen.owner)).toEqual([95_000, 95_000, ["mia-1", "eva-1"], ["Tex", "Rob"]]);
    expect(sums(seen.anna)).toEqual(sums(seen.owner));
    for (const one of [seen.lead, seen.colleague]) {
      expect(sums(one)).toEqual([30_000, 30_000, ["mia-1"], ["Tex"]]);
      expect(JSON.stringify(one)).not.toMatch(/Of eva|Rob|50000|80000|95000/);
    }
    // A page of their team they were not given: it is among the team's reports, and the person's list does not open.
    expect(sums(seen.teammate)).toEqual([null, 50_000, ["eva-1"], ["Rob"]]);
    expect(seen.teammate).not.toHaveProperty("handover");
    expect(seen.stranger).toEqual({ userIds: [3, 4], enabledSince: "2026-12-01T00:00:00.000Z", item: null, card: null, own: null });
  });

  it("carries a word to the next shift to whoever was given the page it is of, but its person and the owner", () => {
    const seen = read(cardRow(HANDED));
    expect(seen.colleague.handover).toEqual({ name: "Anna", pages: ["mia-1"], text: "Of mia's fan" });
    expect(Object.entries(seen).filter(([, one]) => one.handover !== undefined).map(([name]) => name)).toEqual(["lead", "colleague"]);
    expect(read(cardRow({ ...HANDED, handin: { ...HANDED.handin, modelComments: {} } })).colleague).not.toHaveProperty("handover");
  });

  it("of a gone shift tells of its person's right alone", () => {
    const gone = read({ ...cardRow(), listed: null });
    for (const one of Object.values(gone)) expect(one).toEqual({ userIds: [3, 4], enabledSince: "2026-12-01T00:00:00.000Z", item: null, card: null, own: null });
  });
});
