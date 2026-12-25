import { Buffer } from "node:buffer";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { shiftReviewSearch, type ShiftReviewChat, type ShiftReviewMessage } from "@agency_hub_core/contracts";
import type { ShiftReviewFanRow, ShiftReviewMessageRow } from "@agency_hub_core/db";
import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import type { AuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import type { ComputedWork, PersonWork } from "../apps/runtime/src/services/chatter-shifts.ts";
import { BadRequestError, NotFoundError } from "../apps/runtime/src/services/errors.ts";
import {
  computeShiftReview, readShiftReviewChat, readShiftReviewSearch, readShiftReviewSummary, readTeamShiftReview, reviewChatPart,
} from "../apps/runtime/src/services/shift-review.ts";
import { requireTeamReader } from "../apps/runtime/src/services/teams.ts";

// «Разбор смены» in parts, over rows given by hand: each part is the whole review cut, for the same reader, and a
// held closed shift holds no money and nothing of a page its reader may not see.

const read = vi.hoisted(() => ({ messages: vi.fn(), fans: vi.fn(), work: vi.fn() }));

vi.mock("@agency_hub_core/db", async (original) => {
  const none = async () => [];
  return {
    ...await original<object>(),
    readShiftMessages: async (...asked: unknown[]) => {
      const rows: ShiftReviewMessageRow[] = await read.messages(...asked);
      const chats = [...new Set(rows.map((row) => `${row.pageId}:${row.conv}`))].map((key) => rows.filter((row) => `${row.pageId}:${row.conv}` === key)).map((chat) => ({
        ...chat[0]!, own: chat.filter((row) => row.authorId === 7).map((row) => row.ref), lastAt: chat.at(-1)!.at.getTime(), toldBy: chat, rows: () => chat,
      }));
      return { chats, sends: [] };
    },
    listShiftReviewFans: read.fans,
    listPagesByLabels: async () => [{ id: 1, label: "one", platform: "fansly" }, { id: 2, label: "two", platform: "fansly" }],
    listLoginNames: async () => new Map([[7, "me"]]), listOwnerLoginIds: async () => new Set(), readSaleRuleSwitch: async () => ({ screensFrom: null }),
    listPersonScheduleSlotRows: none, listPersonDayLineRows: none, listPersonLoginLinks: none, listPersonWorkingPageIds: none, listLoginPeople: none, listSalePages: none,
    listReportedShiftWindows: async () => new Map(), listShiftReviewGenerations: none, listAllAutomatedTexts: none, listChatterActivityMinutes: none,
    countAuthoredSendsByMinute: none, listShiftFollows: none, listShiftAiUse: none, listShiftSales: none, listShiftSalesWithHomes: none, listSaleFacts: none,
    listSentGenerationLinks: async () => new Map(), listChatsFanWroteRussian: async () => new Set(),
  };
});
vi.mock("../apps/runtime/src/services/chatter-shifts.ts", async (original) => ({
  ...await original<object>(), readPeopleWork: read.work, salesHeldBy: async () => [],
}));
vi.mock("../apps/runtime/src/services/schedule-slots.ts", async (original) => ({ ...await original<object>(), registrySlotOccurrences: async () => new Map() }));
vi.mock("../apps/runtime/src/services/sale-rule-screens.ts", async (original) => ({
  ...await original<object>(), screensRuleOf: () => null, hiddenTeamSales: async () => new Set(),
}));
vi.mock("../apps/runtime/src/services/teams.ts", async (original) => ({
  ...await original<object>(), teamPagesFor: async (_app: unknown, principal: { assignedPageIds: number[] }) => principal.assignedPageIds,
}));

const ME = 7;
const start = Date.parse("2026-12-01T10:00:00Z");
const at = (minutes: number) => new Date(start + minutes * 60_000);
const query = { userId: ME, at: at(30).toISOString() };
/** An app of its own: what is held is held for a database. */
const appOf = () => ({ db: {}, config: {} }) as AppContext;
const app = appOf();
const principal = (role: "owner" | "chatter", pages: number[]) =>
  ({ authMethod: "session", user: { id: 50 + pages.length, role }, assignedPageIds: pages }) as unknown as AuthPrincipal;
const owner = principal("owner", []);

const message = (pageId: number, conv: string, ref: string, minutes: number, text: string, extra: Partial<ShiftReviewMessageRow> = {}): ShiftReviewMessageRow => ({
  pageId, platform: "fansly", conv, ref, at: at(minutes), sent: false, text, priceMills: null, tipMills: null, media: 0, fanNativeId: `9${conv}`,
  mass: false, authorId: null, authorName: null, bought: null, unarchived: false, deletedAt: null, hi: false, pricedHint: false, meaningful: true, ...extra,
});
const mine = { sent: true, authorId: ME, authorName: "me", fanNativeId: null };
const rows = [
  message(1, "100", "r1", -60, "Hello from before"),
  message(1, "100", "r2", 5, "Are you 100% sure (really)?"),
  message(1, "100", "r3", 8, "Of course — always", mine),
  message(1, "100", "r4", 9, "look at this", { ...mine, priceMills: 20_000, bought: true, media: 1 }),
  message(1, "101", "r5", 20, "ПРИВЕТ, как дела"),
  message(2, "200", "r6", 21, "a secret of the other page"),
  message(2, "200", "r7", 22, "noted", mine),
];
const work = (ongoing = false): ComputedWork => ({
  kind: "shift", startedAt: start, endedAt: at(120).getTime(), ongoing, workedMinutes: 120, pauses: [], lastInputAt: at(119).getTime(), lastBeatAt: at(119).getTime(),
  pages: new Map([["one", 100], ["two", 20]]), messages: new Map([["one", 2], ["two", 1]]), salesSince: new Map([["one", start], ["two", start]]),
});
const person = (ongoing = false): Map<number, PersonWork> => new Map([[ME, { username: "me", pageIds: new Map([["one", 1], ["two", 2]]), work: [work(ongoing)] }]]);
let lifetime = 500_000;

beforeEach(() => {
  vi.clearAllMocks();
  lifetime = 500_000;
  read.work.mockImplementation(async () => person());
  read.messages.mockImplementation(async (_db: unknown, input: { pageIds: number[] }) => rows.filter((row) => input.pageIds.includes(row.pageId)));
  read.fans.mockImplementation(async (_db: unknown, { chats }: { chats: Array<{ pageId: number; conv: string }> }): Promise<ShiftReviewFanRow[]> => chats.map(({ pageId, conv }) => ({
    pageId, conv, fanId: Number(conv), fanRef: `9${conv}`, username: `fan_${conv}`, displayName: conv === "100" ? "Mr. Blue" : null, lifetimeNetMills: lifetime, shiftNetMills: 16_000,
  })));
});

describe("the parts of a shift's review", () => {
  it("says in the summary what the whole review says, without a word of the transcripts", async () => {
    const { review } = await computeShiftReview(app, query);
    const summary = await readShiftReviewSummary(app, owner, query);
    const { chats, totals, serverNow, ...rest } = summary;
    const { chats: whole, serverNow: _, ...wholeRest } = review;
    expect(serverNow).toBeTruthy();
    expect(rest).toEqual(wholeRest);
    expect(chats.map(({ key, fanLifetimeNetMills, shiftNetMills }) => ({ key, fanLifetimeNetMills, shiftNetMills })))
      .toEqual(whole.map(({ key, fanLifetimeNetMills, shiftNetMills }) => ({ key, fanLifetimeNetMills, shiftNetMills })));
    expect(chats.find((chat) => chat.key === "one:100")).toMatchObject({
      mine: 2, fan: 1, others: 0, lastAt: at(9).toISOString(), ppv: 1, ppvBought: 1, marks: ["dash"], repeated: 0,
    });
    expect(totals).toMatchObject({ messages: 3, ppvSent: 1, ppvBought: 1, unanswered: 1 });
    const words = JSON.stringify(summary);
    for (const { text } of rows) expect(words).not.toContain(text);
  });

  it("gives a conversation as the review has it, and none that is not in the shift", async () => {
    const { review } = await computeShiftReview(app, query);
    for (const chat of review.chats) {
      expect(await readShiftReviewChat(app, owner, { ...query, chat: chat.key })).toMatchObject({ chat, earlier: null, later: null, total: chat.messages.length });
    }
    // Another chat of the same page, a bare conversation, another page's label on a chat that is there.
    for (const chat of ["one:999", "100", "two:100", ""]) {
      await expect(readShiftReviewChat(app, owner, { ...query, chat })).rejects.toBeInstanceOf(NotFoundError);
    }
  });

  it("cuts every part to the reader's pages, a held shift too", async () => {
    const app = appOf();
    const reader = principal("chatter", [1]);
    const holdTalk = true;
    await readShiftReviewSummary(app, owner, query, { holdTalk });
    expect((await readShiftReviewSummary(app, reader, query, { holdTalk })).chats.map((chat) => chat.key)).toEqual(["one:100", "one:101"]);
    await expect(readShiftReviewChat(app, reader, { ...query, chat: "two:200" }, { holdTalk })).rejects.toBeInstanceOf(NotFoundError);
    expect(await readShiftReviewSearch(app, reader, { ...query, q: "secret" }, { holdTalk })).toMatchObject({ found: [], total: 0 });
    expect(await readShiftReviewSearch(app, owner, { ...query, q: "secret" }, { holdTalk })).toMatchObject({ found: [{ chat: "two:200", ref: "r6" }], total: 1 });
    // One read for the owner's pages, one for the reader's.
    expect(read.messages).toHaveBeenCalledTimes(2);
    // Nobody of its pages, no cookie session: no part of it opens.
    for (const part of [readShiftReviewSummary, readTeamShiftReview]) {
      await expect(part(app, principal("chatter", []), query, { holdTalk })).rejects.toBeInstanceOf(NotFoundError);
      await expect(part(app, { ...reader, authMethod: "device_token" } as AuthPrincipal, query, { holdTalk })).rejects.toThrow("cookie session");
    }
    expect(() => requireTeamReader(reader)).not.toThrow();
  });

  it("holds a closed shift's talk alone: its money is read every time, and nobody's change reaches the next reader", async () => {
    const app = appOf();
    const holdTalk = true;
    const plain = (await computeShiftReview(app, query)).review;
    const cold = (await computeShiftReview(app, query, { holdTalk })).review;
    const { serverNow: _, ...told } = plain;
    expect(cold).toMatchObject(told);
    cold.chats[0]!.messages[0]!.text = "";
    lifetime = 900_000;
    const calls = read.messages.mock.calls.length;
    const warm = (await computeShiftReview(app, query, { holdTalk })).review;
    expect(read.messages.mock.calls.length).toBe(calls);
    expect(warm.chats.map((chat) => chat.messages)).toEqual(plain.chats.map((chat) => chat.messages));
    expect(warm.chats.every((chat) => chat.fanLifetimeNetMills === 900_000)).toBe(true);

    // A shift going on is never held.
    read.work.mockImplementation(async () => person(true));
    await computeShiftReview(app, query, { holdTalk });
    await computeShiftReview(app, query, { holdTalk });
    expect(read.messages.mock.calls.length).toBe(calls + 2);
  });
});

describe("a run of a chat's messages", () => {
  const line = (n: number, text = "x".repeat(300)): ShiftReviewMessage => ({
    ref: `m${n}`, at: at(n).toISOString(), side: "fan", text, priceMills: null, bought: null, tipMills: null, media: 0, inShift: true, by: null, mass: false, byName: null, mine: null,
  });
  const chat = { key: "one:100", pageLabel: "one", platform: "fansly", conversationRef: "100", fanRef: null, fanUsername: null, fanDisplayName: null,
    fanLifetimeNetMills: null, shiftNetMills: 0, earlierHidden: 0, messages: Array.from({ length: 300 }, (_, n) => line(n)) } satisfies ShiftReviewChat;
  const refs = (part: { chat: ShiftReviewChat }) => part.chat.messages.map((one) => one.ref);

  it("opens at the latest and walks the whole chat back and on, each part within its size", () => {
    const all = chat.messages.map((one) => one.ref);
    let part = reviewChatPart(chat, {});
    expect(part.later).toBeNull();
    const back = [...refs(part)];
    while (part.earlier !== null) {
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(30_000);
      part = reviewChatPart(chat, { before: part.earlier });
      back.unshift(...refs(part));
    }
    expect(back).toEqual(all);
    const on = [...refs(part)];
    while (part.later !== null) {
      part = reviewChatPart(chat, { after: part.later });
      on.push(...refs(part));
    }
    expect(on).toEqual(all);
    expect(refs(reviewChatPart({ ...chat, messages: [] }, {}))).toEqual([]);
  });

  it("opens around a message, near an end too, and shows one larger than the room", () => {
    for (const ref of ["m0", "m150", "m299"]) expect(refs(reviewChatPart(chat, { around: ref }))).toContain(ref);
    const middle = refs(reviewChatPart(chat, { around: "m150" }));
    expect(Math.abs(middle.indexOf("m150") - middle.length / 2)).toBeLessThan(3);
    const large = { ...chat, messages: [line(0), line(1, "y".repeat(50_000)), line(2)] };
    expect(refs(reviewChatPart(large, { after: "m0" }))).toEqual(["m1"]);
    expect(refs(reviewChatPart(large, { around: "m1" }))).toEqual(["m1"]);
    expect(refs(reviewChatPart(large, { before: "m0" }))).toEqual([]);
  });

  it("refuses a message of another chat and two places at once", () => {
    expect(() => reviewChatPart(chat, { around: "r1" })).toThrow(NotFoundError);
    expect(() => reviewChatPart(chat, { after: "m1", before: "m2" })).toThrow(BadRequestError);
  });
});

describe("a search in the shift", () => {
  it("takes the words as they are typed, whatever the case, and says where they stand", async () => {
    const search = (q: string, side?: "fan" | "page") => readShiftReviewSearch(app, owner, { ...query, q, side });
    const hit = async (q: string) => {
      const { found } = await search(q);
      return found.map((one) => [one.ref, one.excerpt.slice(one.match.from, one.match.to)]);
    };
    expect(await hit("100% SURE (")).toEqual([["r2", "100% sure ("]]);
    expect(await hit(".*")).toEqual([]);
    expect(await hit("привет")).toEqual([["r5", "ПРИВЕТ"]]);
    expect((await search("look", "fan")).total).toBe(0);
    expect((await search("mr. blue")).chats).toEqual([{ chat: "one:100", in: "name", text: "Mr. Blue", match: { from: 0, to: 8 } }]);
    expect((await search("two")).chats).toMatchObject([{ chat: "two:200", in: "page" }]);
    await expect(search("   ")).rejects.toBeInstanceOf(BadRequestError);
    await expect(search("x".repeat(201))).rejects.toThrow("1 to 200 characters");
  });

  it("gives fifty at most and counts the rest, within 15 KB, no letter cut in two", () => {
    const text = `${"😀".repeat(80)}İ word ${"ж".repeat(300)}`;
    const chats = Array.from({ length: 30 }, (_, n): ShiftReviewChat => ({
      key: `one:${1000 + n}`, pageLabel: "words", platform: "fansly", conversationRef: `${1000 + n}`, fanRef: null, fanUsername: null, fanDisplayName: null,
      fanLifetimeNetMills: null, shiftNetMills: 0, earlierHidden: 0, messages: Array.from({ length: 4 }, (__, m) => ({
        ref: `${n}-${m}`, at: at(m).toISOString(), side: "fan" as const, text, priceMills: null, bought: null, tipMills: null, media: 0, inShift: true, by: null, mass: false, byName: null, mine: null,
      })),
    }));
    const result = shiftReviewSearch(chats, "word");
    expect(result.chats.length + result.found.length).toBe(50);
    expect(result).toMatchObject({ total: 120, chatsTotal: 30 });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(15_000);
    for (const { excerpt, match } of result.found) {
      expect(excerpt.slice(match.from, match.to)).toBe("word");
      // Bytes hold no half of a pair: a broken one would come back as another letter.
      expect(Buffer.from(excerpt, "utf8").toString("utf8")).toBe(excerpt);
    }
  });
});
