import { describe, expect, it } from "vitest";

import { isTeamHiddenSaleHome } from "../apps/runtime/src/services/sale-rule.ts";
import {
  claimedSale,
  classifySale,
  lineAmount,
  pageSums,
  postTexts,
  reasonWords,
  slotWindowOf,
  type DraftContext,
  type DraftSale,
} from "../apps/runtime/src/services/shift-handin-rules.ts";
import { versionCountsMoney } from "@agency_hub_core/db";
import { draftLines } from "../apps/runtime/src/services/shift-handins.ts";
import { fanOf, meaningfulAlias } from "../apps/workboard/src/screens/report/model.ts";

// The shift report's money (ecosystem package F): which sales a draft holds,
// what each line counts, the page sums and the post. Pure.

const ME = 7;
const OTHER = 9;
const SHIFT = 101;
const WORK = `${ME}:2026-11-11T15:14:00.000Z`;
const START = Date.parse("2026-11-11T18:14:00+03:00");

function sale(over: Partial<DraftSale> & { transactionId: number }): DraftSale {
  return {
    pageLabel: "page-1",
    platform: "fansly",
    kind: "message_purchase",
    occurredAt: START + 3_600_000,
    netMills: 40_000,
    home: { kind: "shift", reason: "holder", pot: null, shares: [{ userId: ME, workRef: WORK, shiftId: null, mills: 40_000 }] },
    ppvSenderUserId: null,
    source: "window",
    heldByShift: true,
    inReportWindow: false,
    ...over,
  };
}

const context = (over: Partial<DraftContext> = {}): DraftContext => ({
  shiftId: SHIFT,
  workRef: WORK,
  userIds: new Set([ME]),
  switchOnAt: Date.parse("2026-11-05T00:00:00+03:00"),
  submittedShiftIds: new Set(),
  reported: new Map(),
  handinId: 5,
  ...over,
});

describe("which sales a shift's draft holds", () => {
  it("puts the person's share of the shift's work in «Ваши продажи», another's held sale in «Рядом», an unheld one nowhere", () => {
    expect(classifySale(sale({ transactionId: 1 }), context())).toMatchObject({ group: "mine", shareMills: 40_000, added: false });
    const theirs = sale({
      transactionId: 2,
      home: { kind: "shift", reason: "ppv_sender", pot: null, shares: [{ userId: OTHER, workRef: "9:x", shiftId: null, mills: 40_000 }] },
    });
    expect(classifySale(theirs, context())).toMatchObject({ group: "near", shareMills: 0, toUserId: OTHER });
    expect(classifySale({ ...theirs, heldByShift: false }, context())).toBeNull();
    const pot = sale({ transactionId: 3, home: { kind: "pot", reason: "post_tip", pot: "obshak", shares: [] } });
    expect(classifySale(pot, context())).toMatchObject({ group: "near", toUserId: null });
  });

  it("takes a sale of the days before the shift that the rule gives to this shift (a PPV waiting for its sender's next shift)", () => {
    const next = sale({
      transactionId: 4, source: "before", heldByShift: false, occurredAt: START - 86_400_000,
      home: { kind: "shift", reason: "ppv_sender_next_shift", pot: null, shares: [{ userId: ME, workRef: WORK, shiftId: SHIFT, mills: 40_000 }] },
    });
    expect(classifySale(next, context())).toMatchObject({ group: "mine", added: false });
  });

  it("adds «долёт» only after the switch, only from a shift handed in without it, and only once", () => {
    const late = (over: Partial<DraftSale> = {}) => sale({
      transactionId: 6, source: "before", heldByShift: false, occurredAt: START - 2 * 86_400_000,
      home: { kind: "shift", reason: "holder", pot: null, shares: [{ userId: ME, workRef: "7:prev", shiftId: 99, mills: 12_000 }] },
      ...over,
    });
    // Its own shift's report still to come: it belongs there.
    expect(classifySale(late(), context())).toBeNull();
    // Its own shift was handed in without it: today's report takes it.
    expect(classifySale(late(), context({ submittedShiftIds: new Set([99]) }))).toMatchObject({ group: "mine", added: true, shareMills: 12_000 });
    // Before the switch: the old way (the post) had it.
    expect(classifySale(late(), context({ submittedShiftIds: new Set([99]), switchOnAt: START }))).toBeNull();
    // Another report of the person holds it already.
    expect(classifySale(late(), context({ submittedShiftIds: new Set([99]), reported: new Map([[6, { handinId: 3, shiftId: 99, reportDate: "2026-11-09" }]]) }))).toBeNull();
    // This very report holds it — it was handed in with it: the next draft keeps the line (a hand-in again, a decision cancelled).
    expect(classifySale(late(), context({ submittedShiftIds: new Set([99]), reported: new Map([[6, { handinId: 5, shiftId: SHIFT, reportDate: "2026-11-11" }]]) })))
      .toMatchObject({ group: "mine", added: true, shareMills: 12_000, alreadyIn: null });
    // A look-in's sale has no report of its own.
    const lookIn = late({ home: { kind: "visit", reason: "look_in_last_writer", pot: null, shares: [{ userId: ME, workRef: "7:visit", shiftId: null, mills: 12_000 }] } });
    expect(classifySale(lookIn, context())).toMatchObject({ group: "mine", added: true });
  });

  it("lands «долёт» only in a shift of the sale's model: another model's shift never takes it", () => {
    const late = sale({
      transactionId: 61, pageLabel: "mia-1", source: "before", heldByShift: false, occurredAt: START - 2 * 86_400_000,
      home: { kind: "shift", reason: "holder", pot: null, shares: [{ userId: ME, workRef: "7:prev", shiftId: 99, mills: 12_000 }] },
    });
    const models = (...shift: string[]) => ({ of: (label: string) => (label.startsWith("mia") ? "mia" : "zoe"), shift: new Set(shift) });
    expect(classifySale(late, context({ submittedShiftIds: new Set([99]), models: models("zoe") }))).toBeNull();
    expect(classifySale(late, context({ submittedShiftIds: new Set([99]), models: models("zoe", "mia") })))
      .toMatchObject({ group: "mine", added: true, shareMills: 12_000 });
  });

  it("keeps a sale the person said «не моё» of as their own line with the word, even when it became nobody's (hidden from «Рядом»)", () => {
    // Its home's only person said «не моё»: by the rule it is nobody's now. Without the word it is hidden from «Рядом» (H8).
    const nobodys = { kind: "nobody" as const, reason: "agreed" as const, pot: null, shares: [] };
    const held = sale({ transactionId: 31, home: nobodys });
    expect(isTeamHiddenSaleHome(nobodys.kind)).toBe(true);
    expect(isTeamHiddenSaleHome("shift")).toBe(false);
    expect(classifySale(held, context())).toBeNull();
    const kept = classifySale(held, context({ notMine: new Set([31]) }));
    expect(kept).toMatchObject({ group: "mine", added: false, shareMills: 0, toUserId: null });
    // A «долёт» the person said it of, read by id once its home names them no more: outside the window, still theirs.
    const late = sale({ transactionId: 32, source: "before", heldByShift: false, home: nobodys });
    expect(classifySale(late, context())).toBeNull();
    expect(classifySale(late, context({ notMine: new Set([32]) }))).toMatchObject({ group: "mine", added: true, shareMills: 0 });
    // The line carries the word and counts nothing.
    const [line] = draftLines({ classified: [kept!], senders: new Map() }, [{ transactionId: 31, statement: "not_mine", shareWithUserId: null, note: null, updatedAt: new Date() }]);
    expect(line).toMatchObject({ group: "mine", statement: "not_mine", amountMills: 0, disputed: false });
    // While the rule still gives them a share nothing changes: it is theirs by the rule, the word on it.
    expect(classifySale(sale({ transactionId: 33 }), context({ notMine: new Set([33]) }))).toMatchObject({ group: "mine", shareMills: 40_000 });
  });

  it("marks a sale another report of the person holds: it counts nothing here", () => {
    const held = classifySale(sale({ transactionId: 8 }), context({ reported: new Map([[8, { handinId: 4, shiftId: 100, reportDate: "2026-11-10" }]]) }));
    expect(held?.alreadyIn).toEqual({ shiftId: 100, reportDate: "2026-11-10" });
    expect(classifySale(sale({ transactionId: 8 }), context({ reported: new Map([[8, { handinId: 5, shiftId: SHIFT, reportDate: "2026-11-11" }]]) }))?.alreadyIn).toBeNull();
  });
});

describe("the report's window and sales added by hand", () => {
  it("takes the slot the shift ran in: from the earlier start to the later end, with the slot's pages", () => {
    // A slot of 18:00–02:00 (Moscow) on page 11 and a shift of 19:53–02:04.
    const slots = [{ personId: ME, pageId: 11, startMinute: 18 * 60, endMinute: 2 * 60, weekdays: null, validFrom: null, validTo: null }];
    const window = slotWindowOf(slots, {
      userIds: new Set([ME]), startedAt: Date.parse("2026-11-09T19:53:00+03:00"), endedAt: Date.parse("2026-11-10T02:04:00+03:00"),
    });
    expect(window).toEqual({ from: Date.parse("2026-11-09T18:00:00+03:00"), to: Date.parse("2026-11-10T02:00:00+03:00"), pageIds: [11] });
    expect(slotWindowOf(slots, { userIds: new Set([OTHER]), startedAt: 0, endedAt: 1 })).toBeNull();
  });

  it("gives no window and no pages from a slot the person was taken off for the day (a swap's «off» line acts on its own hours)", () => {
    const standing = { personId: ME, pageId: 11, startMinute: 18 * 60, endMinute: 2 * 60, weekdays: null, validFrom: null, validTo: null };
    const off = { ...standing, validFrom: "2026-11-09", validTo: "2026-11-09", day: "off" as const };
    const shift = { userIds: new Set([ME]), startedAt: Date.parse("2026-11-09T19:53:00+03:00"), endedAt: Date.parse("2026-11-10T02:04:00+03:00") };
    expect(slotWindowOf([standing, off], shift)).toBeNull();
    // Taken off for 18:00–20:00 only: the rest of the slot runs.
    expect(slotWindowOf([standing, { ...off, endMinute: 20 * 60 }], shift))
      .toEqual({ from: Date.parse("2026-11-09T20:00:00+03:00"), to: Date.parse("2026-11-10T02:00:00+03:00"), pageIds: [11] });
    // The next day the standing slot runs again.
    const next = { ...shift, startedAt: shift.startedAt + 86_400_000, endedAt: shift.endedAt + 86_400_000 };
    expect(slotWindowOf([standing, off], next)).toEqual({ from: Date.parse("2026-11-10T18:00:00+03:00"), to: Date.parse("2026-11-11T02:00:00+03:00"), pageIds: [11] });
  });

  it("cuts a slot of every page by a page's «off» for that page, as the rule does (production's shape: no page on the slot)", () => {
    const standing = { personId: ME, pageId: null, startMinute: 12 * 60, endMinute: 20 * 60, weekdays: null, validFrom: null, validTo: null };
    const off = (pageId: number) => ({ ...standing, pageId, validFrom: "2026-11-09", validTo: "2026-11-09", day: "off" as const });
    const shift = { userIds: new Set([ME]), startedAt: Date.parse("2026-11-09T12:30:00+03:00"), endedAt: Date.parse("2026-11-09T14:00:00+03:00") };
    // Taken off 12–20 on both pages they work: no window from the slot.
    expect(slotWindowOf([standing, off(11), off(12)], { ...shift, pagesOfAll: [11, 12] })).toBeNull();
    // Taken off on page 11 only: the slot still runs on page 12.
    expect(slotWindowOf([standing, off(11)], { ...shift, pagesOfAll: [11, 12] }))
      .toEqual({ from: Date.parse("2026-11-09T12:00:00+03:00"), to: Date.parse("2026-11-09T20:00:00+03:00"), pageIds: [12] });
    // No swap: the slot of every page, as before.
    expect(slotWindowOf([standing], { ...shift, pagesOfAll: [11, 12] }))
      .toEqual({ from: Date.parse("2026-11-09T12:00:00+03:00"), to: Date.parse("2026-11-09T20:00:00+03:00"), pageIds: [11, 12] });
  });

  it("hides a sale nobody held from «Рядом», exposes it at $0 when chatter messaged that fan, and «моё» counts it plainly", () => {
    const nobody = sale({
      transactionId: 21, heldByShift: false, inReportWindow: true, netMills: 4_000,
      home: { kind: "nobody", reason: "no_holder", pot: null, shares: [] },
    });
    expect(classifySale(nobody, context())).toBeNull();
    expect(classifySale({ ...nobody, inReportWindow: false }, context())).toBeNull();
    // Chatter personally messaged this fan on this page -> surfaces in «Рядом» at $0 (both window and same-day before).
    expect(classifySale(nobody, context({ messagedNobodyIds: new Set([21]) })))
      .toMatchObject({ group: "near", shareMills: 0, added: false });
    expect(classifySale({ ...nobody, source: "before", inReportWindow: true }, context({ messagedNobodyIds: new Set([21]) })))
      .toMatchObject({ group: "near", shareMills: 0, added: false });
    // Explicitly closed as owner_nobody or already in another report stays hidden even if messaged.
    expect(classifySale({ ...nobody, home: { kind: "nobody", reason: "owner_nobody", pot: null, shares: [] } }, context({ messagedNobodyIds: new Set([21]) }))).toBeNull();
    expect(classifySale(nobody, context({ messagedNobodyIds: new Set([21]), reported: new Map([[21, { handinId: 99, shiftId: 88, reportDate: "2026-11-10" }]]) }))).toBeNull();
    // The person's word on a nobody's sale counts at once (owner, 2026-11-26): no owner's question.
    expect(lineAmount({ group: "near", netMills: 4_000, shareMills: 0, homeKind: "nobody", homeReason: "no_holder", statement: "mine", alreadyIn: false }))
      .toEqual({ amountMills: 4_000, disputed: false });
  });

  it("formats waiting PPV reason words for the sender, a named colleague, and with a deadline", () => {
    const deadline = new Date("2026-11-30T11:20:00Z"); // 14:20 MSK
    expect(reasonWords({
      group: "near", added: false, reason: "ppv_sender_no_shift", homeKind: "waiting",
      toName: null, senderName: "Никита", isOwnWaiting: true, waitsUntil: deadline, alreadyIn: null,
    })).toContain("ваш PPV, уйдёт в вашу следующую смену (до 30 нояб., 14:20)");
    expect(reasonWords({
      group: "near", added: false, reason: "ppv_sender_no_shift", homeKind: "waiting",
      toName: null, senderName: "Олег", isOwnWaiting: false, waitsUntil: deadline, alreadyIn: null,
    })).toContain("PPV от Олега, уйдёт в следующую смену Олега (до 30 нояб., 14:20)");
    expect(reasonWords({
      group: "near", added: false, reason: "ppv_sender_no_shift", homeKind: "waiting",
      toName: null, senderName: null, alreadyIn: null,
    })).toBe("PPV коллеги, уйдёт в следующую смену отправителя");
  });

  it("counts a sale added by hand only with «моё»: plainly when nobody's; disputed — claimed, counting nothing — when the rule or another report gives it away", () => {
    const base = { group: "mine" as const, netMills: 120_000, shareMills: 0, alreadyIn: false, claimed: true };
    expect(lineAmount({ ...base, homeKind: "nobody", homeReason: "no_holder", statement: "mine" })).toEqual({ amountMills: 120_000, disputed: false });
    expect(lineAmount({ ...base, homeKind: "nobody", homeReason: "ppv_sender_no_shift", statement: "mine" })).toEqual({ amountMills: 120_000, disputed: false });
    expect(lineAmount({ ...base, homeKind: "shift", homeReason: "last_writer", statement: "mine" })).toEqual({ amountMills: 0, disputed: true, claimedMills: 120_000 });
    // Another person's handed-in report holds it: a dispute with that colleague, never paid to both.
    expect(lineAmount({ ...base, homeKind: "nobody", homeReason: "no_holder", statement: "mine", otherReport: true })).toEqual({ amountMills: 0, disputed: true, claimedMills: 120_000 });
    // The owner's «никому» is no one's to take by a word.
    expect(lineAmount({ ...base, homeKind: "nobody", homeReason: "owner_nobody", statement: "mine" })).toEqual({ amountMills: 0, disputed: true, claimedMills: 120_000 });
    expect(lineAmount({ ...base, homeKind: "nobody", homeReason: "no_holder", statement: null })).toEqual({ amountMills: 0, disputed: false });
    expect(lineAmount({ ...base, shareMills: 120_000, homeKind: "shift", homeReason: "owner_claim", statement: "mine" })).toEqual({ amountMills: 120_000, disputed: false });
    const added = claimedSale(sale({ transactionId: 22, source: "before", home: { kind: "shift", reason: "last_writer", pot: null, shares: [{ userId: OTHER, workRef: "9:x", shiftId: 7, mills: 120_000 }] } }), context(), false);
    expect(added).toMatchObject({ group: "mine", added: true, claimed: true, toUserId: OTHER, shareMills: 0 });
    expect(reasonWords({ group: "mine", added: true, reason: "owner_claim", homeKind: "shift", toName: null, senderName: null, alreadyIn: null })).toBe("отдано владельцем");
  });
});

describe("what a line counts", () => {
  const base = { netMills: 40_000, shareMills: 40_000, homeKind: "shift" as const, homeReason: "holder" as const, alreadyIn: false };
  it("is the share by the rule, 0 for «не моё», half of one's own share for «делим с…»", () => {
    expect(lineAmount({ ...base, group: "mine", statement: null })).toEqual({ amountMills: 40_000, disputed: false });
    expect(lineAmount({ ...base, group: "mine", statement: "not_mine" })).toEqual({ amountMills: 0, disputed: false });
    expect(lineAmount({ ...base, group: "mine", statement: "share" })).toEqual({ amountMills: 20_000, disputed: false });
    expect(lineAmount({ ...base, netMills: 7_201, shareMills: 7_201, group: "mine", statement: "share" }).amountMills).toBe(3_601);
    // A part of the sale by the rule ($10 of $40): «пополам» halves that part, never grows it to half the sale.
    expect(lineAmount({ ...base, shareMills: 10_000, group: "mine", statement: "share" })).toEqual({ amountMills: 5_000, disputed: false });
  });
  it("counts «моё» on a near sale whole when nobody's; when someone else's it is disputed: claimed, counting nothing until settled", () => {
    const nobodys = { ...base, shareMills: 0, homeKind: "nobody" as const, homeReason: "no_holder" as const, group: "near" as const, statement: "mine" as const };
    expect(lineAmount(nobodys)).toEqual({ amountMills: 40_000, disputed: false });
    expect(lineAmount({ ...nobodys, otherReport: true })).toEqual({ amountMills: 0, disputed: true, claimedMills: 40_000 });
    expect(lineAmount({ ...nobodys, homeReason: "owner_nobody" })).toEqual({ amountMills: 0, disputed: true, claimedMills: 40_000 });
    expect(lineAmount({ ...base, shareMills: 0, homeKind: "shift", group: "near", statement: "mine" })).toEqual({ amountMills: 0, disputed: true, claimedMills: 40_000 });
    expect(lineAmount({ ...base, shareMills: 0, homeKind: "pot", homeReason: "post_tip", group: "near", statement: "mine" })).toEqual({ amountMills: 0, disputed: true, claimedMills: 40_000 });
    expect(lineAmount({ ...base, shareMills: 0, homeKind: "decide", homeReason: "no_last_writer", group: "near", statement: "mine" })).toEqual({ amountMills: 0, disputed: true, claimedMills: 40_000 });
    expect(lineAmount({ ...base, shareMills: 0, group: "near", statement: null })).toEqual({ amountMills: 0, disputed: false });
  });
  it("counts nothing of a sale another report holds", () => {
    expect(lineAmount({ ...base, alreadyIn: true, group: "mine", statement: null }).amountMills).toBe(0);
  });
});

describe("the draft's lines and sums", () => {
  it("applies the person's words, sets aside a word the line no longer takes, and sums pages", () => {
    const facts = {
      classified: [
        classifySale(sale({ transactionId: 1 }), context())!,
        classifySale(sale({ transactionId: 2, pageLabel: "page-2", netMills: 10_000, home: { kind: "shift", reason: "holder", pot: null, shares: [{ userId: ME, workRef: WORK, shiftId: null, mills: 10_000 }] } }), context())!,
        claimedSale(sale({ transactionId: 3, home: { kind: "nobody", reason: "no_holder", pot: null, shares: [] } }), context(), false),
      ],
      senders: new Map<number, number>(),
    };
    const at = new Date();
    const lines = draftLines(facts, [
      { transactionId: 1, statement: "share", shareWithUserId: OTHER, note: null, updatedAt: at },
      // «моё» was said when the sale was near; it is the person's now: the word is set aside.
      { transactionId: 2, statement: "mine", shareWithUserId: null, note: "обещал вернуться", updatedAt: at },
      { transactionId: 3, statement: "mine", shareWithUserId: null, note: "договорился в личке", updatedAt: at },
    ]);
    expect(lines.map((line) => [line.transactionId, line.group, line.statement, line.amountMills, line.disputed, line.claimedMills ?? null])).toEqual([
      [1, "mine", "share", 20_000, false, null],
      [2, "mine", null, 10_000, false, null],
      [3, "mine", "mine", 40_000, false, null],
    ]);
    expect(lines[0]!.shareWithUserId).toBe(OTHER);
    expect(lines[1]!.note).toBe("обещал вернуться");
    const sums = pageSums(lines.filter((line) => line.group === "mine" || line.amountMills !== 0), ["page-1", "page-2", "page-3"]);
    expect(sums).toEqual({
      pages: [{ pageLabel: "page-1", amountMills: 60_000 }, { pageLabel: "page-2", amountMills: 10_000 }, { pageLabel: "page-3", amountMills: 0 }],
      totalMills: 70_000,
    });
  });

  it("counts a sale under an open «Спор» no decision stands on and says it is disputed, so the ledger holds it (review 2026-12, P0-1)", () => {
    const facts = { classified: [classifySale(sale({ transactionId: 4 }), context())!], senders: new Map<number, number>() };
    const [held] = draftLines({ ...facts, held: new Set([4]) }, []);
    expect(held).toMatchObject({ amountMills: 40_000, disputed: true });
    expect(held).not.toHaveProperty("claimedMills");
    // Decided or closed: nothing holds it.
    expect(draftLines({ ...facts, held: new Set<number>() }, [])[0]).toMatchObject({ amountMills: 40_000, disputed: false });
  });
});

describe("the sums add up", () => {
  it("rounds each page to the cent and makes the total of the pages, so the post's page lines equal its total", () => {
    // Three pages of $7.992 each: exactly $23.976, but $7.99 + $7.99 + $7.99 is what a person sees and the ledger reads.
    const lines = ["a-1", "b-1", "c-1"].map((pageLabel) => ({ pageLabel, amountMills: 7_992 }));
    const sums = pageSums(lines, ["a-1", "b-1", "c-1"]);
    expect(sums.pages.map((page) => page.amountMills)).toEqual([7_990, 7_990, 7_990]);
    expect(sums.totalMills).toBe(23_970);
    const [post] = postTexts({
      reportDate: "2026-11-11",
      tag: "#alex",
      pages: sums.pages.map((page) => ({ ...page, platform: "fansly", modelSlug: "mia", modelName: "Mia" })),
      lines: lines.map((line) => ({ ...line, platform: "fansly", kind: "tip", fan: { name: "A", username: null, fanRef: "1" }, note: null })),
      comment: "",
      modelComments: {},
      offPlatform: [],
    });
    const dollars = (text: string) => Math.round(Number(text.replace(/[$,]/g, "")) * 100);
    const pageLines = [...post!.text.matchAll(/^• \S+ - (\$[\d,.]+)$/gmu)].map((match) => dollars(match[1]!));
    const total = dollars(/Общий доход: (\$[\d,.]+)/u.exec(post!.text)![1]!);
    expect(pageLines).toEqual([799, 799, 799]);
    expect(pageLines.reduce((sum, cents) => sum + cents, 0)).toBe(total);
    // Half a cent goes up.
    expect(pageSums([{ pageLabel: "a-1", amountMills: 7_995 }], ["a-1"]).totalMills).toBe(8_000);
  });
});

describe("the post in «Отчётность»", () => {
  it("writes one post per model, the accounts and total of its pages, the fans by sum, off-platform only in the comment", () => {
    const posts = postTexts({
      reportDate: "2026-11-11",
      tag: "#alex",
      pages: [
        { pageLabel: "mia-1", platform: "fansly", modelSlug: "mia", modelName: "Mia", amountMills: 119_200 },
        { pageLabel: "zoe-1", platform: "fansly", modelSlug: "zoe", modelName: "Zoe", amountMills: 36_000 },
        { pageLabel: "mia-of", platform: "onlyfans", modelSlug: "mia", modelName: "Mia", amountMills: 0 },
      ],
      lines: [
        { pageLabel: "mia-1", platform: "fansly", kind: "tip", amountMills: 80_000, fan: { name: "A", username: "fan_a", fanRef: "1" }, note: "секстинг" },
        { pageLabel: "mia-1", platform: "fansly", kind: "message_purchase", amountMills: 39_200, fan: { name: "B", username: null, fanRef: "2" }, note: null },
        { pageLabel: "zoe-1", platform: "fansly", kind: "message_purchase", amountMills: 12_000, fan: { name: "C", username: "fan_c", fanRef: "3" }, note: null },
        { pageLabel: "zoe-1", platform: "fansly", kind: "message_purchase", amountMills: 24_000, fan: { name: "C", username: "fan_c", fanRef: "3" }, note: null },
        { pageLabel: "zoe-1", platform: "fansly", kind: "subscription", amountMills: 0, fan: { name: "D", username: "fan_d", fanRef: "4" }, note: null },
      ],
      comment: "Без оплаты, на следующую смену: фан B ждёт кастом",
      modelComments: {},
      offPlatform: [{ amountMills: 50_000, fromWhom: "фан E", whatFor: "кастом" }],
    });
    expect(posts.map((post) => post.modelSlug)).toEqual(["mia", "zoe"]);
    expect(posts[0]!.text).toBe([
      "🗓 Дата: 11.11.2026",
      "👤 Чаттер: #alex",
      "",
      "📌 Аккаунты:",
      "Fansly",
      "• mia-1 - $119.20",
      "OF",
      "• mia-of - $0.00",
      "",
      "💰Общий доход: $119.20",
      "",
      "📈 Основные продажи:",
      "https://fansly.com/fan_a/posts - tip $80.00. секстинг",
      "B - ppv $39.20",
      "",
      "📝 Комментарий:",
      "Без оплаты, на следующую смену: фан B ждёт кастом",
      "Мимо площадки, ждёт подтверждения владельца: $50.00 от фан E, кастом",
    ].join("\n"));
    expect(posts[1]!.text).toContain("💰Общий доход: $36.00");
    expect(posts[1]!.text).toContain("https://fansly.com/fan_c/posts - ppv x2 $36.00");
    expect(posts[1]!.text).not.toContain("fan_d");
    expect(posts[1]!.text).not.toContain("Мимо площадки");
  });

  it("writes into each model's post that model's own comment, the general one where a model has none", () => {
    const post = (comment: string, modelComments: Record<string, string>) => postTexts({
      reportDate: "2026-11-11",
      tag: "#alex",
      pages: [
        { pageLabel: "mia-1", platform: "fansly", modelSlug: "mia", modelName: "Mia", amountMills: 0 },
        { pageLabel: "zoe-1", platform: "fansly", modelSlug: "zoe", modelName: "Zoe", amountMills: 0 },
      ],
      lines: [],
      comment,
      modelComments,
      offPlatform: [],
    }).map((one) => one.text.split("📝 Комментарий:\n")[1] ?? "");
    expect(post("", { mia: "Mia: фан ждёт кастом", zoe: "Zoe: тихо" })).toEqual(["Mia: фан ждёт кастом", "Zoe: тихо"]);
    expect(post("на обе", {})).toEqual(["на обе", "на обе"]);
    expect(post("на обе", { zoe: "" })).toEqual(["на обе", ""]);
  });
});

describe("a version that counts money (round 2, N1)", () => {
  it("counts by a line, by «мимо площадки», or by a total; an empty version counts nothing", () => {
    expect(versionCountsMoney({ lines: [], offPlatform: [], totalMills: 0 })).toBe(false);
    expect(versionCountsMoney({ lines: [{}], offPlatform: [], totalMills: 0 })).toBe(true);
    expect(versionCountsMoney({ lines: [], offPlatform: [{}], totalMills: 5_000 })).toBe(true);
    expect(versionCountsMoney({ lines: [], offPlatform: [], totalMills: 5_000 })).toBe(true);
  });
});

describe("fan label with page_alias", () => {
  it("prefers a meaningful page_alias and ignores noisy non-alphanumeric markers like +", () => {
    expect(meaningfulAlias("Theo/UK/")).toBe("Theo/UK/");
    expect(meaningfulAlias("+")).toBeNull();
    expect(meaningfulAlias("   ")).toBeNull();
    expect(fanOf({ fan: { alias: "Theo/UK/", name: "Lincoln92_", username: "Lincoln92_" } })).toBe("Theo/UK/");
    expect(fanOf({ fan: { alias: "+", name: "Lincoln92_", username: "Lincoln92_" } })).toBe("Lincoln92_");
    expect(fanOf({ fan: { alias: null, name: null, username: "Lincoln92_" } })).toBe("Lincoln92_");
  });
});

