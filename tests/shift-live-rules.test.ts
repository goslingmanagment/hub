import { describe, expect, it } from "vitest";

import {
  SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS,
  averagePriceMills,
  shiftPpvWithoutFollowUp,
  shiftReviewCounts,
  type ShiftReviewRuleChat,
  type ShiftReviewRuleMessage,
} from "@agency_hub_core/contracts";
import type { ShiftReviewGenerationRow, ShiftReviewMessageRow, ShiftReviewSendRow } from "@agency_hub_core/db";
import { autoOpenings, isAutomatedText, openingsHashOf } from "../apps/runtime/src/services/automated-texts.ts";
import { mergeShiftNumbersParts, numbersOf, shiftNumbersOf, type ShiftJob, type ShiftNumbersRow } from "../apps/runtime/src/services/chatter-numbers.ts";
import {
  SHIFT_NUMBERS_REVISION, firstDifference, shiftPageKeyOf, shiftPageKeysOf, shownOf, storedRowOf,
} from "../apps/runtime/src/services/shift-numbers.ts";
import { chatOriginsOf, type ChatMessage } from "../apps/runtime/src/services/shift-review.ts";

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
