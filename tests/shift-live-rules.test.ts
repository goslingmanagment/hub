import { describe, expect, it } from "vitest";

import {
  CHATTER_SHIFT_MIN_MESSAGES,
  CHATTER_SHIFT_MIN_WORKED_MINUTES,
  SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS,
  averagePriceMills,
  shiftLivePace,
  shiftLivePaid,
  shiftLivePpv,
  shiftLiveStaleBySends,
  shiftLiveWaiting,
  shiftPpvWithoutFollowUp,
  shiftReviewCounts,
  shiftReviewWaits,
  shiftThresholdLeft,
  type ShiftReviewRuleChat,
  type ShiftReviewRuleMessage,
} from "@agency_hub_core/contracts";
import type { ShiftReviewGenerationRow, ShiftReviewMessageRow, ShiftReviewSendRow } from "@agency_hub_core/db";
import { SHIFT_LIVE_ITEMS_MAX, shiftLiveAt, type WbShiftLiveDoc } from "@agency_hub_core/shared";
import { autoOpenings, isAutomatedText, openingsHashOf } from "../apps/runtime/src/services/automated-texts.ts";
import { mergeShiftNumbersParts, numbersOf, shiftNumbersOf, type ShiftJob, type ShiftNumbersRow } from "../apps/runtime/src/services/chatter-numbers.ts";
import { handedOverPagesOf, latePagesOf, livePaidOf } from "../apps/runtime/src/services/shift-live-facts.ts";
import {
  SHIFT_NUMBERS_REVISION, firstDifference, shiftPageKeyOf, shiftPageKeysOf, shownOf, storedRowOf,
} from "../apps/runtime/src/services/shift-numbers.ts";
import { chatOriginsOf, shiftChatsOf, shiftRuleDataOf, type ChatMessage } from "../apps/runtime/src/services/shift-review.ts";

// Revision 3 of a shift's numbers: an automated welcome is told by one rule; a mailing's PPV is not the chatter's; both
// PPV prices; a PPV nobody followed up for an hour is «брошенный»; a stored row keeps each page's part, and a read cut
// to some pages takes those parts only when every page's key is the shift's as it is now.

const MIN = 60_000;
const START = Date.parse("2026-11-20T08:00:00Z");
const END = START + 6 * 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

type Facts = Partial<ShiftReviewRuleMessage> & { at: string; side: "fan" | "page" };

function fact(at: number, side: "fan" | "page", extra: Partial<ShiftReviewRuleMessage> = {}): ShiftReviewRuleMessage {
  const base: Facts = {
    at: iso(at), side, by: side === "page" ? "me" : null, byName: null, mass: false, inShift: at >= START && at <= END,
    priceMills: null, bought: null, ...extra,
  };
  const mine = base.by === "me" && base.inShift ? (extra.mine ?? { replySeconds: null }) : null;
  return { ...base, mine } as ShiftReviewRuleMessage;
}

const chat = (key: string, messages: ShiftReviewRuleMessage[]): ShiftReviewRuleChat => ({ key, pageLabel: key.split(":")[0]!, messages });
const abandoned = (chats: ShiftReviewRuleChat[]) => shiftPpvWithoutFollowUp({ chats }, {
  from: START, until: END, minAgeSeconds: SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS,
});

describe("isAutomatedText", () => {
  const openings = autoOpenings(["Hey babe! Thanks for subscribing, check out my menu below"]);

  it("knows a welcome by its opening, in another case and punctuation, and nothing else", () => {
    expect(isAutomatedText("hey babe... thanks for SUBSCRIBING!! check out my menu below 💕", openings)).toBe(true);
    expect(isAutomatedText("hey babe, how was your day?", openings)).toBe(false);
    expect(isAutomatedText("💕💕", openings)).toBe(false);
    expect(isAutomatedText("hey babe thanks for subscribing", [])).toBe(false);
  });
});

describe("the chatter's PPVs (shiftReviewCounts)", () => {
  it("leaves a mailing's PPV out of every PPV number and keeps both prices", () => {
    const counts = shiftReviewCounts({
      chats: [
        chat("p:1", [
          fact(START + 10 * MIN, "page", { priceMills: 20_000, bought: true }),
          fact(START + 20 * MIN, "page", { priceMills: 30_000, bought: false }),
          // A PPV the extension reported priced, its price not in the archive yet: sent, no price.
          fact(START + 30 * MIN, "page", { pricedHint: true }),
          // The mailing's PPV, bought: none of the chatter's PPVs.
          fact(START + 40 * MIN, "page", { priceMills: 50_000, bought: true, mass: true }),
        ]),
      ],
    }, []);
    expect(counts).toMatchObject({
      messages: 3, massMessages: 1, ppvSent: 3, ppvBought: 1, sentPrices: [20_000, 30_000], boughtPrices: [20_000],
    });
  });

  it("names each counted reply with when it was sent", () => {
    const counts = shiftReviewCounts({
      chats: [chat("p:1", [fact(START + 5 * MIN, "fan"), fact(START + 7 * MIN, "page", { mine: { replySeconds: 120 } })])],
    }, []);
    expect(counts.replies).toEqual([{ at: START + 7 * MIN, seconds: 120 }]);
    expect(counts.replyDelays).toEqual([120]);
  });
});

describe("shiftPpvWithoutFollowUp", () => {
  const ppv = START + 60 * MIN;

  it("takes a PPV nobody followed up for an hour before the end, and says the fan wrote after it", () => {
    const found = abandoned([chat("p:1", [fact(ppv, "page", { priceMills: 25_000, bought: false }), fact(ppv + 5 * MIN, "fan")])]);
    expect(found).toEqual([{ chat: "p:1", at: ppv, priceMills: 25_000, ageSeconds: (END - ppv) / 1000, fanWrote: true, twoInRow: false }]);
  });

  it("is followed up by anyone's free message with words or a file: a colleague's too", () => {
    const followUps: Array<Partial<ShiftReviewRuleMessage>> = [
      { by: "other", byName: "colleague" },
      { by: "none" },
      // Media only: meaningful (the database says so before any text is hidden).
      { meaningful: true },
    ];
    for (const extra of followUps) {
      expect(abandoned([chat("p:1", [fact(ppv, "page", { priceMills: 25_000 }), fact(ppv + 10 * MIN, "page", extra)])])).toEqual([]);
    }
  });

  it("is not followed up by a mailing, an automated message, a Hi greeting, a PPV, an «ok», or a message the fan never saw", () => {
    const notFollowUps: Array<Partial<ShiftReviewRuleMessage>> = [
      { mass: true },
      { by: "auto" },
      { hi: true },
      { meaningful: false },
      { deletedAt: iso(ppv + 10 * MIN + 5_000) },
    ];
    for (const extra of notFollowUps) {
      expect(abandoned([chat("p:1", [fact(ppv, "page", { priceMills: 25_000 }), fact(ppv + 10 * MIN, "page", extra)])])).toHaveLength(1);
    }
  });

  it("leaves out a bought PPV, a mailing's, one younger than the hour, and one sent before `from`", () => {
    expect(abandoned([chat("p:1", [fact(ppv, "page", { priceMills: 25_000, bought: true })])])).toEqual([]);
    expect(abandoned([chat("p:1", [fact(ppv, "page", { priceMills: 25_000, mass: true })])])).toEqual([]);
    expect(abandoned([chat("p:1", [fact(END - 30 * MIN, "page", { priceMills: 25_000 })])])).toEqual([]);
    expect(abandoned([chat("p:1", [fact(START - 30 * MIN, "page", { priceMills: 25_000 })])])).toEqual([]);
  });

  it("marks PPV after PPV with no follow-up between them, both of them", () => {
    const found = abandoned([chat("p:1", [fact(ppv, "page", { priceMills: 25_000 }), fact(ppv + 3 * MIN, "page", { priceMills: 35_000 })])]);
    expect(found.map((one) => [one.priceMills, one.twoInRow])).toEqual([[25_000, true], [35_000, true]]);
    // A follow-up between them, then the second left alone: the first is not abandoned, the second is alone.
    const apart = abandoned([chat("p:1", [
      fact(ppv, "page", { priceMills: 25_000 }), fact(ppv + 2 * MIN, "page"), fact(ppv + 3 * MIN, "page", { priceMills: 35_000 }),
    ])]);
    expect(apart.map((one) => [one.priceMills, one.twoInRow])).toEqual([[35_000, false]]);
  });

  it("weighs a page handed over by its handover: a PPV half an hour before it is no abandoned one, though the shift went on", () => {
    const watchTo = START + 120 * MIN;
    const chats = [
      chat("a-1:1", [fact(watchTo - 30 * MIN, "page", { priceMills: 25_000 })]),
      chat("b-1:2", [fact(START + 60 * MIN, "page", { priceMills: 30_000 })]),
    ];
    const shift = { pages: [{ pageLabel: "a-1", watchFrom: iso(START), watchTo: iso(watchTo) }, { pageLabel: "b-1" }] };
    const found = shiftPpvWithoutFollowUp({ shift, chats }, { from: START, until: END, minAgeSeconds: SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS });
    expect(found.map((one) => one.chat)).toEqual(["b-1:2"]);
    // Not handed over, the same PPV stood four and a half hours with no word: abandoned.
    expect(abandoned(chats).map((one) => one.chat)).toEqual(["b-1:2", "a-1:1"]);
    // Two hours before the handover with no word by then: abandoned on the chatter's watch.
    const early = [chat("a-1:1", [fact(watchTo - 120 * MIN + MIN, "page", { priceMills: 25_000 })])];
    expect(shiftPpvWithoutFollowUp({ shift, chats: early }, { from: START, until: END, minAgeSeconds: SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS }))
      .toMatchObject([{ chat: "a-1:1", ageSeconds: (120 - 1) * 60 }]);
  });

  it("with a window of the last minutes: the PPVs waiting for a word, no older than asked", () => {
    const now = START + 200 * MIN;
    const data = { chats: [chat("p:1", [fact(now - 50 * MIN, "page", { priceMills: 25_000 }), fact(now - 10 * MIN, "page", { priceMills: 30_000, by: "other" })])] };
    expect(shiftPpvWithoutFollowUp(data, { from: START, until: now, minAgeSeconds: 5 * 60, maxAgeSeconds: 60 * 60 }).map((one) => one.priceMills))
      .toEqual([25_000]);
  });
});

// ── A shift's pages apart (revision 3) ──

const PAGE_A = { id: 11, label: "a-1" };
const PAGE_B = { id: 12, label: "b-1" };
const USER = 7;

function row(pageId: number, conv: string, ref: string, at: number, side: "fan" | "page", extra: Partial<ShiftReviewMessageRow> = {}): ShiftReviewMessageRow {
  return {
    pageId, platform: "fansly", conv, ref, at: new Date(at), sent: side === "page", text: "hey there", priceMills: null, tipMills: null, media: 0,
    fanNativeId: side === "fan" ? `fan-${conv}` : null, mass: false, authorId: side === "page" ? USER : null, authorName: side === "page" ? "chatter" : null,
    bought: null, unarchived: false, deletedAt: null, hi: false, pricedHint: false, meaningful: true, ...extra,
  };
}

function send(pageId: number, ref: string, at: number): ShiftReviewSendRow {
  return {
    pageId, platform: "fansly", ref, conversationRef: null, fanRef: "fan", composedWith: "hand", edited: null, observedAt: new Date(at),
    inArchive: true, inSocket: false, deleted: false,
  };
}

function twoPages() {
  const rows = [
    row(PAGE_A.id, "100", "1", START + 30 * MIN, "fan"),
    row(PAGE_A.id, "100", "2", START + 32 * MIN, "page", { priceMills: 20_000, bought: false }),
    row(PAGE_B.id, "200", "3", START + 40 * MIN, "fan"),
    row(PAGE_B.id, "200", "4", START + 45 * MIN, "page", { priceMills: 40_000, bought: true }),
  ];
  return shiftNumbersOf({
    rows, sends: [send(PAGE_A.id, "2", START + 32 * MIN), send(PAGE_B.id, "4", START + 45 * MIN)],
    fans: { writtenFans: [`${PAGE_A.id}:fan-100`, `${PAGE_B.id}:fan-200`], paidFans: [`${PAGE_B.id}:fan-200`] },
    userId: USER, username: "chatter", labelOf: new Map([[PAGE_A.id, PAGE_A.label], [PAGE_B.id, PAGE_B.label]]), openings: [], start: START, end: END,
  });
}

function jobOf(pages: Array<{ id: number; label: string }>): ShiftJob {
  return {
    userId: USER, username: "chatter", end: END, pages,
    shift: { startedAt: START, endedAt: END, workedMinutes: 300, ongoing: false } as ShiftJob["shift"],
    allFansPageIds: pages.map((page) => page.id),
    pageWatches: pages.map((page) => ({ pageId: page.id, pageLabel: page.label, from: START, to: END, handedOver: false })),
    colleagueSpans: [],
  };
}

describe("a shift's pages apart", () => {
  it("counts each page alone in the one pass, the whole as their merge", () => {
    const counted = twoPages();
    const a = counted.byPage[String(PAGE_A.id)]!;
    const b = counted.byPage[String(PAGE_B.id)]!;
    expect(a).toMatchObject({ messages: 1, ppvSent: 1, ppvBought: 0, sentPrices: [20_000], abandonedPpv: 1, replyDelays: [120], writtenFans: [`${PAGE_A.id}:fan-100`] });
    expect(b).toMatchObject({ messages: 1, ppvSent: 1, ppvBought: 1, boughtPrices: [40_000], abandonedPpv: 0, replyDelays: [300], paidFans: [`${PAGE_B.id}:fan-200`] });
    const { byPage: _parts, ...whole } = counted;
    expect(whole).toEqual(mergeShiftNumbersParts([a, b]));
    expect(numbersOf([{ row: whole, workedMinutes: 300 }])).toMatchObject({
      ppvSent: 2, ppvBought: 1, ppvAveragePriceMills: 40_000, ppvSentAveragePriceMills: 30_000, abandonedPpv: 1, ppvShare: 1,
    });
  });

  it("serves a read cut to one page from that page's part, the shift's minutes its own", () => {
    const counted = twoPages();
    const whole = jobOf([PAGE_A, PAGE_B]);
    const stored = {
      revision: SHIFT_NUMBERS_REVISION, startedAt: new Date(START), endedAt: new Date(END),
      numbers: { ...counted, pageKeys: shiftPageKeysOf(whole, []) } as unknown as Record<string, unknown>,
    };
    const onA = jobOf([PAGE_A]);
    const part = storedRowOf(stored, onA, []);
    expect(part).toEqual(mergeShiftNumbersParts([counted.byPage[String(PAGE_A.id)]!]));
    // Worked minutes are the shift's, taken once by the reader.
    expect(numbersOf([{ row: part!, workedMinutes: onA.shift.workedMinutes }])).toMatchObject({ workedMinutes: 300, messages: 1, abandonedPpv: 1 });
    expect(storedRowOf(stored, whole, [])).toEqual(mergeShiftNumbersParts([counted.byPage[String(PAGE_A.id)]!, counted.byPage[String(PAGE_B.id)]!]));
  });

  it("misses strictly: another revision, a page's key moved, a page with no part, a shift that ended elsewhere", () => {
    const counted = twoPages();
    const whole = jobOf([PAGE_A, PAGE_B]);
    const stored = {
      revision: SHIFT_NUMBERS_REVISION, startedAt: new Date(START), endedAt: new Date(END),
      numbers: { ...counted, pageKeys: shiftPageKeysOf(whole, []) } as unknown as Record<string, unknown>,
    };
    expect(storedRowOf({ ...stored, revision: 2 }, whole, [])).toBeNull();
    // A revision-2 row has no parts at all.
    const { byPage: _parts, ...old } = counted;
    expect(storedRowOf({ ...stored, numbers: old as unknown as Record<string, unknown> }, jobOf([PAGE_A]), [])).toBeNull();
    // Page A handed over earlier now: its key moved, the read is counted again.
    const handedOver = { ...jobOf([PAGE_A]), pageWatches: [{ pageId: PAGE_A.id, pageLabel: PAGE_A.label, from: START, to: END - 60 * MIN, handedOver: true }] };
    expect(storedRowOf(stored, handedOver, [])).toBeNull();
    // Other openings of automated messages: every page's key moves.
    expect(storedRowOf(stored, jobOf([PAGE_A]), ["thanks for subscribing"])).toBeNull();
    expect(storedRowOf(stored, jobOf([{ id: 13, label: "c-1" }]), [])).toBeNull();
    expect(storedRowOf({ ...stored, endedAt: new Date(END - MIN) }, whole, [])).toBeNull();
  });
});

describe("a page handed over in «Смены» (shiftNumbersOf)", () => {
  it("takes no PPV sent half an hour before the page's handover for an abandoned one", () => {
    const handedAt = START + 62 * MIN;
    const counted = shiftNumbersOf({
      rows: [row(PAGE_A.id, "100", "1", START + 30 * MIN, "fan"), row(PAGE_A.id, "100", "2", START + 32 * MIN, "page", { priceMills: 20_000, bought: false })],
      sends: [send(PAGE_A.id, "2", START + 32 * MIN)],
      fans: { writtenFans: [`${PAGE_A.id}:fan-100`], paidFans: [] },
      userId: USER, username: "chatter", labelOf: new Map([[PAGE_A.id, PAGE_A.label]]), openings: [], start: START, end: END,
      pageWatches: [{ pageId: PAGE_A.id, pageLabel: PAGE_A.label, from: START, to: handedAt, handedOver: true }],
    });
    expect(counted).toMatchObject({ ppvSent: 1, abandonedPpv: 0 });
  });
});

describe("averagePriceMills", () => {
  it("is whole mills rounded down in integers, the server's and a screen's alike", () => {
    expect(averagePriceMills([])).toBeNull();
    // Math.round of 10 002.5 made a screen a mill above the server.
    expect(averagePriceMills([10_000, 10_005])).toBe(10_002);
    expect(averagePriceMills([19_990, 19_995, 20_000])).toBe(19_995);
    const row: ShiftNumbersRow = { ...mergeShiftNumbersParts([]), ppvSent: 2, ppvBought: 2, sentPrices: [10_000, 10_005], boughtPrices: [10_000, 10_005] };
    expect(numbersOf([{ row, workedMinutes: 60 }])).toMatchObject({ ppvSentAveragePriceMills: 10_002, ppvAveragePriceMills: 10_002 });
  });
});

describe("a stored shift's keys are the same whatever order the facts come in", () => {
  const templates = ["Welcome cutie! So happy you are here", "Thanks for the renewal, babe, you are the best"];

  it("gives the same openings and their hash for the same templates in another order", () => {
    expect(autoOpenings([...templates].reverse())).toEqual(autoOpenings(templates));
    expect(openingsHashOf(["b opening", "a opening"])).toBe(openingsHashOf(["a opening", "b opening"]));
  });

  it("gives a page the same key for its watch windows and the templates in another order", () => {
    const job = jobOf([PAGE_A]);
    const windows = [
      { pageId: PAGE_A.id, pageLabel: PAGE_A.label, from: START, to: START + 60 * MIN, handedOver: true },
      { pageId: PAGE_A.id, pageLabel: PAGE_A.label, from: START + 120 * MIN, to: END, handedOver: false },
    ];
    const one = shiftPageKeyOf({ ...job, pageWatches: windows }, PAGE_A, autoOpenings(templates));
    const other = shiftPageKeyOf({ ...job, pageWatches: [...windows].reverse() }, PAGE_A, autoOpenings([...templates].reverse()));
    expect(other).toBe(one);
  });
});

describe("an AI text linked to a sent message (chatOriginsOf)", () => {
  const TEXT = "i saved something special just for you tonight, want to see it?";
  function shown(pageId: number): ChatMessage {
    return { ...row(pageId, "300", "555", START + 30 * MIN, "page", { text: TEXT }), by: "me", personal: true, pending: false };
  }
  const generation: ShiftReviewGenerationRow = {
    generationRef: "gen-b", feature: "fast-reply", pageId: PAGE_B.id, conv: "300", fanRef: null, createdAt: new Date(START + 29 * MIN), completion: TEXT,
    draft: null,
  };
  const originOn = (pageId: number) => chatOriginsOf({
    chat: { shown: [shown(pageId)] }, mine: () => true, sendByRef: new Map(), generations: [generation], chatGenerations: [],
    links: new Map([[`${PAGE_B.id}:555`, "gen-b"]]),
  })[0];

  it("is of the page it was made on: the same message id on another page takes nothing of it", () => {
    expect(originOn(PAGE_B.id)).toMatchObject({ origin: "ai" });
    expect(originOn(PAGE_A.id)).toMatchObject({ origin: "own", aiShare: null });
  });
});

describe("the shadow check (shownOf)", () => {
  it("weighs the facts a period merges, not only one shift's rounded numbers", () => {
    const base: ShiftNumbersRow = { ...mergeShiftNumbersParts([]), messages: 3, replyDelays: [100, 200, 300], writtenFans: ["1:a", "1:b"] };
    // The same facts in another order: equal.
    expect(firstDifference(shownOf({ ...base, replyDelays: [300, 100, 200], writtenFans: ["1:b", "1:a"] }), shownOf(base))).toBeNull();
    // The same median, count and hour, other delays: a week's median would differ.
    const other = { ...base, replyDelays: [50, 200, 350] };
    expect(numbersOf([{ row: other, workedMinutes: 0 }])).toEqual(numbersOf([{ row: base, workedMinutes: 0 }]));
    expect(firstDifference(shownOf(other), shownOf(base))).toBe("replyDelays [3] ≠ [3], с места 0");
  });
});

describe("numbersOf", () => {
  it("shares PPVs among personal messages only", () => {
    const part: ShiftNumbersRow = {
      ...mergeShiftNumbersParts([]), messages: 4, massMessages: 6, ppvSent: 1, sentPrices: [10_000],
    };
    expect(numbersOf([{ row: part, workedMinutes: 60 }])).toMatchObject({ ppvShare: 0.25, ppvSentAveragePriceMills: 10_000, ppvAveragePriceMills: null });
  });
});

// ── The five live numbers of a going shift (PR-H5): what waits (shift-live-rules.ts), and which of it is late at a moment
// (`shiftLiveAt`) ──

/** The blocks at a moment, each fan named by their chat's key; a chat of the page `<page>:<conversation>`. */
function shownAt(facts: Partial<WbShiftLiveDoc>, now: number, online: readonly string[] = []) {
  const keys = [facts.ppvs, facts.paid, facts.waits].flatMap((ones) => (ones ?? []).map((one) => one.chat));
  const chats = Object.fromEntries(keys.map((key) => {
    const [pageLabel, conversationRef] = key.split(":") as [string, string];
    return [key, { pageLabel, conversationRef, platform: "fansly" as const, fanName: null, ...(online.includes(key) ? { online: true as const } : {}) }];
  }));
  const blocks = shiftLiveAt({ ppvs: [], paid: [], waits: [], pace: shiftLivePace([], now), late: [], ...facts, chats }, now);
  const byKey = <Item extends { pageLabel: string; conversationRef: string; platform: string; fanName: string | null }>(items: readonly Item[]) =>
    items.map(({ pageLabel, conversationRef, platform: _platform, fanName: _name, ...one }) => ({ chat: `${pageLabel}:${conversationRef}`, ...one }));
  return { ...blocks, ppv: { ...blocks.ppv, items: byKey(blocks.ppv.items) }, paid: { ...blocks.paid, items: byKey(blocks.paid.items) }, waiting: { ...blocks.waiting, items: byKey(blocks.waiting.items) } };
}

describe("M1: the live PPVs without a follow-up (shiftLivePpv)", () => {
  const now = START + 200 * MIN;
  const live = (
    chats: ShiftReviewRuleChat[],
    purchases: Array<{ chat: string; at: number; messageRef?: string | null }> = [],
    shift?: Parameters<typeof shiftLivePpv>[0]["shift"],
  ) => {
    const byChat = new Map<string, Array<{ at: number; messageRef?: string | null }>>();
    for (const one of purchases) {
      byChat.set(one.chat, [...(byChat.get(one.chat) ?? []), { at: one.at, messageRef: one.messageRef ?? null }]);
    }
    const ppvs = shiftLivePpv({ chats, ...(shift === undefined ? {} : { shift }) }, { from: START, until: now, purchases: byChat });
    return shownAt({ ppvs }, now).ppv.items.map(({ fanOnline: _seen, ...one }) => one);
  };

  it("takes the chatter's PPVs of the shift an hour or more without a word, by chat, with the fan's word and PPV after PPV", () => {
    const found = live([
      chat("p:1", [fact(now - 90 * MIN, "page", { priceMills: 20_000 }), fact(now - 85 * MIN, "page", { priceMills: 30_000 }), fact(now - 20 * MIN, "fan")]),
      chat("p:2", [fact(now - 70 * MIN, "page", { priceMills: 25_000 })]),
      // Younger than the hour: not yet.
      chat("p:3", [fact(now - 40 * MIN, "page", { priceMills: 25_000 })]),
    ]);
    expect(found).toEqual([
      { chat: "p:1", ppvs: 2, oldestSeconds: 90 * 60, fanWrote: true, twoInRow: true },
      { chat: "p:2", ppvs: 1, oldestSeconds: 70 * 60, fanWrote: false, twoInRow: false },
    ]);
  });

  it("takes a PPV as bought the moment its fan's purchase is known, a minute ago too, before the archive or the offer catches up", () => {
    const chats = [chat("p:1", [fact(now - 90 * MIN, "page", { priceMills: 20_000, bought: false })]), chat("p:2", [fact(now - 80 * MIN, "page", { priceMills: 20_000 })])];
    expect(live(chats).map((one) => one.chat)).toEqual(["p:1", "p:2"]);
    expect(live(chats, [{ chat: "p:1", at: now - MIN }]).map((one) => one.chat)).toEqual(["p:2"]);
    // A purchase before the PPV is not its purchase.
    expect(live(chats, [{ chat: "p:2", at: now - 81 * MIN }]).map((one) => one.chat)).toEqual(["p:1", "p:2"]);
  });

  it("takes one PPV for one purchase: never two, and never when a PPV known bought already took it", () => {
    // A PPV known bought, then one not: the one purchase is the bought one's, the other still waits.
    const boughtFirst = [chat("p:1", [
      fact(now - 120 * MIN, "page", { priceMills: 20_000, bought: true }),
      fact(now - 115 * MIN, "page", { priceMills: 30_000, bought: false }),
    ])];
    expect(live(boughtFirst, [{ chat: "p:1", at: now - 60 * MIN }])).toEqual([
      { chat: "p:1", ppvs: 1, oldestSeconds: 115 * 60, fanWrote: false, twoInRow: false },
    ]);
    // Two PPVs neither known bought yet: one purchase takes the nearest before it, the other still waits.
    const twice = [chat("p:1", [fact(now - 90 * MIN, "page", { priceMills: 20_000 }), fact(now - 88 * MIN, "page", { priceMills: 30_000 })])];
    expect(live(twice, [{ chat: "p:1", at: now - 2 * MIN }])).toEqual([
      { chat: "p:1", ppvs: 1, oldestSeconds: 90 * 60, fanWrote: false, twoInRow: false },
    ]);
    // Two purchases, two PPVs: both bought.
    expect(live(twice, [{ chat: "p:1", at: now - 2 * MIN }, { chat: "p:1", at: now - MIN }])).toEqual([]);
    // One PPV, one purchase a minute ago: nothing waits.
    expect(live([chat("p:1", [fact(now - 75 * MIN, "page", { priceMills: 20_000 })])], [{ chat: "p:1", at: now - MIN }])).toEqual([]);
    // A purchase whose exact messageRef is another PPV (e.g. a pre-shift PPV outside the shown window) never clears the chatter's PPV.
    expect(live(
      [chat("p:1", [{ ...fact(now - 90 * MIN, "page", { priceMills: 20_000, bought: false }), ref: "in-shift-ppv" }])],
      [{ chat: "p:1", at: now - 30 * MIN, messageRef: "pre-shift-colleague-ppv" }],
    )).toEqual([{ chat: "p:1", ppvs: 1, oldestSeconds: 90 * 60, fanWrote: false, twoInRow: false }]);
    // A pre-shift PPV already bought before the shift never steals an unmatched shift-time purchase of an in-shift PPV.
    expect(live(
      [chat("p:1", [
        { ...fact(START - 40 * MIN, "page", { priceMills: 15_000, bought: true }), ref: "pre-shift-bought" },
        { ...fact(now - 90 * MIN, "page", { priceMills: 20_000, bought: false }), ref: "in-shift-ppv" },
      ])],
      [{ chat: "p:1", at: now - MIN, messageRef: null }],
    )).toEqual([]);
  });

  it("weighs nothing of a page the chatter handed over: its PPVs are the colleague's to follow up now", () => {
    const watchTo = now - 100 * MIN;
    const handed = { pages: [{ pageLabel: "a-1", watchFrom: iso(START), watchTo: iso(watchTo) }] };
    expect(live([chat("a-1:1", [fact(watchTo - 70 * MIN, "page", { priceMills: 20_000 })])], [], handed)).toEqual([]);
    // A page held to this minute still counts.
    const held = { pages: [{ pageLabel: "a-1", watchFrom: iso(START), watchTo: iso(now) }] };
    expect(live([chat("a-1:1", [fact(now - 70 * MIN, "page", { priceMills: 20_000 })])], [], held)).toMatchObject([{ chat: "a-1:1", oldestSeconds: 70 * 60 }]);
  });
});

describe("M2: the fans who paid and wait (shiftLivePaid)", () => {
  const now = START + 200 * MIN;
  const waitingAt = (...[events, answers]: Parameters<typeof shiftLivePaid>) => shownAt({ paid: shiftLivePaid(events, answers) }, now).paid.items;

  it("waits past ten minutes since Hub knew of the payment, an OnlyFans webhook late by its row's time", () => {
    const events = [
      { chat: "p:1", kind: "ppv" as const, at: now - 30 * MIN, knownAt: now - 30 * MIN },
      { chat: "p:2", kind: "tip" as const, at: now - 9 * MIN, knownAt: now - 9 * MIN },
      // OnlyFans: paid half an hour ago, the webhook came five minutes ago: not yet a wait.
      { chat: "p:3", kind: "ppv" as const, at: now - 30 * MIN, knownAt: now - 5 * MIN },
    ];
    expect(waitingAt(events, new Map())).toEqual([{ chat: "p:1", kind: "ppv", waitingSeconds: 30 * 60 }]);
  });

  it("is answered by a word since the payment's own time, a fast reply before the OnlyFans import too", () => {
    const events = [{ chat: "p:1", kind: "tip" as const, at: now - 30 * MIN, knownAt: now - 12 * MIN }];
    // The chatter answered 25 minutes ago (their confirmed send, not in the archive yet), before Hub knew of the tip.
    expect(waitingAt(events, new Map([["p:1", [now - 25 * MIN]]]))).toEqual([]);
    // A word before the payment answers nothing of it.
    expect(waitingAt(events, new Map([["p:1", [now - 31 * MIN]]]))).toHaveLength(1);
  });

  it("names a chat once, by its first payment still waiting, the longest wait first", () => {
    const events = [
      { chat: "p:1", kind: "tip" as const, at: now - 20 * MIN, knownAt: now - 20 * MIN },
      { chat: "p:1", kind: "ppv" as const, at: now - 40 * MIN, knownAt: now - 40 * MIN },
      { chat: "p:2", kind: "ppv" as const, at: now - 50 * MIN, knownAt: now - 50 * MIN },
    ];
    expect(waitingAt(events, new Map())).toEqual([
      { chat: "p:2", kind: "ppv", waitingSeconds: 50 * 60 },
      { chat: "p:1", kind: "ppv", waitingSeconds: 40 * 60 },
    ]);
  });

  it("takes every payment of a page whose every fan is the shift's, a shared page's in the chats the person wrote in, none of a page handed over", () => {
    const payment = (pageId: number, conv: string, minutesBefore: number) => ({ pageId, conv, occurredAt: new Date(now - minutesBefore * MIN) });
    const watches = [
      { pageId: 1, from: START, to: now, handedOver: false },
      { pageId: 2, from: START, to: now, handedOver: false },
      { pageId: 3, from: START, to: now - 30 * MIN, handedOver: true },
    ];
    const shift = { start: START, watches, allFans: new Set([1, 3]), handedOver: handedOverPagesOf(watches, now), wroteIn: new Set(["2:mine"]) };
    expect([...shift.handedOver]).toEqual([3]);
    const paid = livePaidOf([
      payment(1, "any", 20),
      // Before the shift held the page: not its.
      { pageId: 1, conv: "early", occurredAt: new Date(START - MIN) },
      // A shared page: the chat the person wrote in, not another.
      payment(2, "mine", 20),
      payment(2, "theirs", 20),
      // Handed over 30 minutes ago, paid 40 minutes ago: the colleague's now.
      payment(3, "gone", 40),
    ], shift);
    expect(paid.map((one) => `${one.pageId}:${one.conv}`)).toEqual(["1:any", "2:mine"]);
  });
});

describe("M3: the fans waiting now (shiftLiveWaiting)", () => {
  const now = START + 200 * MIN;
  const labelOf = new Map([[PAGE_A.id, PAGE_A.label]]);
  const waitsOfRows = (rows: ShiftReviewMessageRow[], pages?: Parameters<typeof shiftRuleDataOf>[4]) => {
    const chats = shiftChatsOf({ rows, sends: [], userId: USER, username: "chatter", openings: [], start: START, end: now });
    const data = shiftRuleDataOf(chats, labelOf, START, now, pages);
    return { data, waits: shiftReviewWaits(data) };
  };

  it("counts the waits over twenty minutes, the longest, and the fans who wrote again after a silence", () => {
    const { waits } = waitsOfRows([
      row(PAGE_A.id, "1", "11", now - 50 * MIN, "fan"),
      row(PAGE_A.id, "1", "12", now - 30 * MIN, "fan"),
      row(PAGE_A.id, "2", "21", now - 25 * MIN, "fan"),
      row(PAGE_A.id, "3", "31", now - 5 * MIN, "fan"),
      // Answered: no wait.
      row(PAGE_A.id, "4", "41", now - 60 * MIN, "fan"),
      row(PAGE_A.id, "4", "42", now - 55 * MIN, "page"),
    ]);
    const facts = shiftLiveWaiting(waits, now);
    expect(facts.map((one) => one.chat).sort()).toEqual(["a-1:1", "a-1:2", "a-1:3"]);
    expect(shownAt({ waits: facts }, now).waiting).toEqual({
      over: 2, oldestSeconds: 50 * 60, cameBack: 1,
      items: [{ chat: "a-1:1", waitingSeconds: 50 * 60, cameBack: true }, { chat: "a-1:2", waitingSeconds: 25 * 60, cameBack: false }],
    });
    // Sixteen minutes on, the third is over twenty too.
    expect(shownAt({ waits: facts }, now + 16 * MIN).waiting).toMatchObject({ over: 3, oldestSeconds: 66 * 60 });
  });

  it("leaves out a wait cut by a handover of its page: it is no longer the chatter's to answer", () => {
    const watchTo = now - 30 * MIN;
    const { waits } = waitsOfRows([row(PAGE_A.id, "1", "11", now - 60 * MIN, "fan")], {
      pageWatches: [{ pageId: PAGE_A.id, pageLabel: PAGE_A.label, from: START, to: watchTo, handedOver: true }],
    });
    expect(shiftLiveWaiting(waits, now)).toEqual([]);
  });
});

describe("M4 and M5: what the shift lacks, and the pace", () => {
  it("M4: what a going shift lacks were it closed now", () => {
    expect(shiftThresholdLeft({ workedMinutes: CHATTER_SHIFT_MIN_WORKED_MINUTES - 25, messages: CHATTER_SHIFT_MIN_MESSAGES - 12 }))
      .toEqual({ leftMinutes: 25, leftMessages: 12 });
    expect(shiftThresholdLeft({ workedMinutes: CHATTER_SHIFT_MIN_WORKED_MINUTES, messages: CHATTER_SHIFT_MIN_MESSAGES })).toBeNull();
    expect(shiftThresholdLeft(undefined)).toBeNull();
  });

  it("M5: the last hour's reply median beside the whole shift's", () => {
    const now = START + 200 * MIN;
    const replies = [
      { at: now - 150 * MIN, seconds: 600 },
      { at: now - 120 * MIN, seconds: 400 },
      { at: now - 50 * MIN, seconds: 60 },
      { at: now - 10 * MIN, seconds: 121 },
    ];
    expect(shiftLivePace(replies, now)).toEqual({ hourMedianSeconds: 91, hourReplies: 2, shiftMedianSeconds: 261, shiftReplies: 4 });
    expect(shiftLivePace([], now)).toEqual({ hourMedianSeconds: null, hourReplies: 0, shiftMedianSeconds: null, shiftReplies: 0 });
  });

  it("M5 from the review's own counts: a reply is named with when it was sent", () => {
    const now = START + 200 * MIN;
    const chats = shiftChatsOf({
      rows: [row(PAGE_A.id, "1", "11", now - 30 * MIN, "fan"), row(PAGE_A.id, "1", "12", now - 28 * MIN, "page")],
      sends: [], userId: USER, username: "chatter", openings: [], start: START, end: now,
    });
    const data = shiftRuleDataOf(chats, new Map([[PAGE_A.id, PAGE_A.label]]), START, now);
    expect(shiftLivePace(shiftReviewCounts(data, shiftReviewWaits(data)).replies, now)).toMatchObject({ hourMedianSeconds: 120, hourReplies: 1 });
  });
});

describe("the live shift's pages late and its fans", () => {
  const now = START + 200 * MIN;

  it("leaves a page the shift handed over out of the pages late", () => {
    const page = (id: number, label: string) => ({ id, label, platform: "onlyfans" });
    const send = (pageId: number) => ({ pageId, observedAt: new Date(now - 30 * MIN), inArchive: false });
    const late = latePagesOf({ pages: [page(1, "of-1"), page(2, "of-2")], handedOver: new Set([2]), sends: [send(1), send(2)], stops: [], now: new Date(now) });
    expect(shownAt({ late }, now).stalePages).toEqual([{ pageLabel: "of-1", lagMinutes: 30 }]);
  });

  it("an OnlyFans page is late by a confirmed send the archive still lacks after fifteen minutes, never by one orphan send", () => {
    expect([...shiftLiveStaleBySends([
      { page: "of-1", at: now - 40 * MIN, inArchive: true },
      { page: "of-1", at: now - 30 * MIN, inArchive: false },
      { page: "of-1", at: now - 20 * MIN, inArchive: false },
      // Ten minutes: not late yet.
      { page: "of-2", at: now - 10 * MIN, inArchive: false },
      // One send the archive never took, the later ones in it: that send's, not the page's.
      { page: "of-3", at: now - 50 * MIN, inArchive: false },
      { page: "of-3", at: now - 40 * MIN, inArchive: true },
    ], now)]).toEqual([["of-1", now - 30 * MIN]]);
  });

  it("names the most urgent first, the active ones before the rest, at most SHIFT_LIVE_ITEMS_MAX", () => {
    const ppvs = Array.from({ length: 14 }, (_, index) => ({ chat: `p:${index}`, at: iso(now - (60 + index) * MIN), fanWrote: index === 2, twoInRow: false }));
    const { items, ...counts } = shownAt({ ppvs }, now, ["p:5"]).ppv;
    expect(items).toHaveLength(SHIFT_LIVE_ITEMS_MAX);
    expect(items.slice(0, 4).map((one) => one.chat)).toEqual(["p:5", "p:2", "p:13", "p:12"]);
    expect(counts).toEqual({ count: 14, chats: 14, oldestSeconds: 73 * 60, fanActive: 2, twoInRowChats: 0 });
  });
});
