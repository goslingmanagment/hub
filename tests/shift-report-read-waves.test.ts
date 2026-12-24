import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";
import type { HandinVersionLine } from "@agency_hub_core/db";
import type * as ClaimsModule from "../apps/runtime/src/services/sale-claims.ts";
import type * as CheckModule from "../apps/runtime/src/services/shift-handin-check.ts";
import type * as BoardModule from "../apps/runtime/src/services/shift-report-board-view.ts";
import type * as DraftModule from "../apps/runtime/src/services/shift-report-draft.ts";

// A report is read in waves (services/shift-report-read.ts `readReportFacts`): at once on the pool, in turn inside a
// transaction, the same answer either way. A read writes nothing, whatever is due on the report, and another reader's
// claims are those of the lines their view shows.

const NOW = new Date("2026-12-23T12:00:00Z");

const db = vi.hoisted(() => {
  const state = { reading: 0, most: 0, log: [] as string[], asked: {} as Record<string, unknown[][]>, answers: {} as Record<string, unknown> };
  /** A read of the database: how many go at once, and in what order they begin and end. */
  const read = (name: string) => async (...args: unknown[]) => {
    (state.asked[name] ??= []).push(args);
    state.log.push(name);
    state.reading += 1;
    state.most = Math.max(state.most, state.reading);
    await new Promise((resolve) => setTimeout(resolve, 1));
    state.reading -= 1;
    state.log.push(`${name} done`);
    const answer = state.answers[name];
    return typeof answer === "function" ? (answer as (...input: unknown[]) => unknown)(...args) : answer;
  };
  return { state, read, reads: (...names: string[]) => Object.fromEntries(names.map((name) => [name, read(name)])) };
});

vi.mock("@agency_hub_core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  ...db.reads("findHandinByShift", "listHandinVersions", "listHandinMarks", "listOffPlatform", "listHandinPostCopies", "listHandinNames",
    "listHandinAgentKeyNames", "listHandinSaleFans", "findHandinPersonOfUser"),
}));
vi.mock("../apps/runtime/src/services/sale-claims.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof ClaimsModule>()), ...db.reads("readReportClaims", "settleAskedTakes"), claimsOfReport: (_claims: unknown, input: object) => [input],
}));
vi.mock("../apps/runtime/src/services/shift-handin-check.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof CheckModule>()), ...db.reads("checkReportNow", "moveWhenDue", "readGoneReport"),
}));
vi.mock("../apps/runtime/src/services/shift-report-board-view.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof BoardModule>()), ...db.reads("readBoardFacts", "ownShiftsForBoard"),
  boardOf: (report: { handin: object }, facts: object, reader: { actor: { access: string } }) => ({
    board: { ...facts, ...reader, handin: report.handin, candidate: null, columns: [], post: reader.actor.access === "own" ? {} : null }, silentAt: null, takeable: [], ownBefore: [], lines: [],
  }),
}));
vi.mock("../apps/runtime/src/services/shift-report-draft.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof DraftModule>()),
  ...db.reads("pageCatalog", "draftFacts", "lineDetails"),
  draftLines: (facts: { lines: HandinVersionLine[] }) => facts.lines,
}));
vi.mock("../apps/runtime/src/services/sale-arbiter.ts", async (importOriginal) => ({ ...(await importOriginal<object>()), ...db.reads("saleArbiterMinutesNow") }));
vi.mock("../apps/runtime/src/services/chatter-shifts.ts", async (importOriginal) => ({ ...(await importOriginal<object>()), ...db.reads("readPeopleWork") }));
vi.mock("../apps/runtime/src/services/collection-stops.ts", async (importOriginal) => ({ ...(await importOriginal<object>()), ...db.reads("collectionStopsOf") }));
vi.mock("../apps/runtime/src/services/ledger-payouts.ts", async (importOriginal) => ({ ...(await importOriginal<object>()), ...db.reads("ledgerGet") }));

const { readSubject } = await import("../apps/runtime/src/services/shift-handins.ts");

type Subject = Parameters<typeof readSubject>[2];
type Actor = Parameters<typeof readSubject>[1];

const line = (transactionId: number, pageLabel: string, more: Partial<HandinVersionLine> = {}): HandinVersionLine => ({
  transactionId, offPlatformId: null, group: "mine", pageLabel, kind: "tip", occurredAt: NOW.toISOString(), netMills: 10_000,
  rule: { home: "shift", reason: "holder", shareMills: 10_000, toUserId: null, senderUserId: null },
  alreadyIn: null, statement: null, shareWithUserId: null, note: null, amountMills: 10_000, added: false, disputed: false, ...more,
});
const VERSION = {
  id: 91, handinId: 9, version: 1, submittedAt: NOW, door: "workboard", actorUserId: 1, agentKeyId: 5, telegramMessageRef: null, telegramSenderId: null,
  totalMills: 20_000, pages: [{ pageLabel: "a", amountMills: 10_000 }, { pageLabel: "b", amountMills: 10_000 }], lines: [line(71, "a"), line(72, "b")],
  offPlatform: [], comment: "", modelComments: {}, dayPaid: null, ruleVersion: "1", madeFor: null, reportDate: "2026-12-23",
};
const HANDIN = {
  id: 9, shiftId: 7, userId: 1, personId: 1, reportDate: "2026-12-23", state: "submitted", comment: "", modelComments: {}, currentVersion: 1, submittedAt: NOW,
  draftUpdatedAt: null, phase: "counted", phaseAt: NOW, fixingFrom: null, postCopiedAt: NOW, postCopiedVersion: 1, lateSales: 0, goneKeptVersion: null,
};
const subjectOf = (state: Subject["shift"]["state"]): Subject => ({
  shift: {
    id: 7, userId: 1, state, startedAt: new Date("2026-12-23T04:00:00Z"), endedAt: new Date("2026-12-23T11:00:00Z"), workedMinutes: 400, reportDate: "2026-12-23",
    pages: ["a", "b"].map((pageLabel) => ({ pageLabel, activeMinutes: 1, messages: 1, salesFrom: "2026-12-23T04:00:00Z" })), pauses: [], mergedInto: null,
  },
  person: { personId: 1, code: "mira", displayName: "Мира", userIds: [1], reportTag: "#mira", submitsShiftSince: new Date("2026-11-01T00:00:00Z") } as unknown as Subject["person"],
  userIds: [1], enabled: true,
});
const person = (userId: number, role: string, pageIds: number[]): Actor => ({ kind: "person", userId, role, pageIds, door: "workboard" });
const OWN = person(1, "chatter", [1, 2]);

/** The report as `actor` reads it, over the pool or inside a transaction (one checked-out connection). */
async function read(actor: Actor, state: Subject["shift"]["state"] = "going", inside: "pool" | "transaction" = "pool") {
  Object.assign(db.state, { reading: 0, most: 0, log: [], asked: {} });
  const app = { db: inside === "pool" ? {} : { $client: { release() {} } }, config: {}, logger: { warn: vi.fn() } };
  return readSubject(app as unknown as Parameters<typeof readSubject>[0], actor, subjectOf(state), NOW, { withPost: true });
}
const times = (name: string) => db.state.asked[name]?.length ?? 0;

beforeEach(() => {
  db.state.answers = {
    pageCatalog: {
      idOf: new Map([["a", 1], ["b", 2]]), labelOf: new Map([[1, "a"], [2, "b"]]),
      info: new Map(["a", "b"].map((label) => [label, { platform: "fansly", modelSlug: `m-${label}`, modelName: label }])),
    },
    findHandinByShift: HANDIN, listHandinVersions: [VERSION], listHandinMarks: [{ transactionId: 71 }], listOffPlatform: [],
    listHandinPostCopies: [{ modelSlug: "m-a", version: 1, copiedAt: NOW }], saleArbiterMinutesNow: 15,
    draftFacts: (...input: unknown[]) => ({ lines: [line(71, "a"), line(72, "b"), line(73, "a", { note: `marks: ${(input[5] as unknown[]).length}` })] }),
    lineDetails: new Map(), listHandinNames: new Map([[1, "Мира"]]), listHandinAgentKeyNames: new Map([[5, "Агент"]]), listHandinSaleFans: new Map(),
    findHandinPersonOfUser: { userIds: [2, 22] }, readReportClaims: null, readGoneReport: null, collectionStopsOf: [],
    ledgerGet: { from: "2026-12-23", to: "2026-12-23", days: [] }, readPeopleWork: new Map(),
    readBoardFacts: (_db: unknown, _report: unknown, input: object) => ({ ...input, colleagues: [] }), ownShiftsForBoard: { shifts: [], arriving: null },
  };
});

describe("a report is read", () => {
  it("in waves of at most four on the pool and in turn inside a transaction, each read once, with one answer", async () => {
    const pool = await read(OWN);
    expect(db.state.most).toBeGreaterThan(1);
    expect(db.state.most).toBeLessThanOrEqual(4);
    const once = Object.values(db.state.asked).map((asked) => asked.length);
    expect(once.every((count) => count === 1)).toBe(true);
    const inside = await read(OWN, "going", "transaction");
    expect(db.state.most).toBe(1);
    expect(inside).toEqual(pool);
    // What the waves read beforehand reaches the board.
    expect(pool.board).toMatchObject({ arbiterMinutes: 15, postCopies: [{ modelSlug: "m-a" }], post: { seen: false } });
  });

  it("as it stands, though its check is due: nothing is checked, moved or settled, and its row is read once", async () => {
    db.state.answers.findHandinByShift = { ...HANDIN, phase: "checking" };
    const report = await read(OWN);
    const steps = ["pageCatalog", "findHandinByShift"];
    expect(db.state.log.slice(0, steps.length * 2)).toEqual(steps.flatMap((step) => [step, `${step} done`]));
    expect(["findHandinByShift", "checkReportNow", "moveWhenDue", "settleAskedTakes"].map(times)).toEqual([1, 0, 0, 0]);
    expect(report.board).toMatchObject({ handin: { phase: "checking" } });
  });

  it("by a colleague: the claims of the lines they see alone, and nothing of the person's own", async () => {
    const report = await read(person(2, "chatter", [1]));
    expect(report.claims).toEqual([expect.objectContaining({ lineIds: [71], own: false, reader: { userIds: [2, 22], decides: false } })]);
    expect(["listHandinMarks", "draftFacts", "lineDetails", "ownShiftsForBoard", "ledgerGet", "readPeopleWork"].map(times)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("by a team lead before the hand-in: the draft with its marks, asked once the versions are known to be none", async () => {
    db.state.answers.listHandinVersions = [];
    const report = await read(person(3, "team_lead", [1, 2]), "closed");
    expect(times("listHandinMarks")).toBe(1);
    expect(db.state.log.indexOf("listHandinMarks")).toBeGreaterThan(db.state.log.indexOf("listHandinVersions done"));
    expect(report.view?.lines.at(-1)?.note).toBe("marks: 1");
  });
});
