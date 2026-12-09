import { describe, expect, it } from "vitest";

import type { TeamShiftReviewResponse } from "@agency_hub_core/contracts";
import type { ShiftSale } from "@agency_hub_core/db";
import { countedSaleMills, salesByOrigin, salesSplit, summariesOf } from "@agency_hub_core/ui/shiftReview";
import { workRef } from "../apps/runtime/src/services/agent-team-sales.ts";
import type { ComputedWork } from "../apps/runtime/src/services/chatter-shifts.ts";
import { oldSettlementOf, oldShiftCounts, saleOriginOf } from "../apps/runtime/src/services/chatter-stats.ts";
import { peopleLoginsOf, ruledWork } from "../apps/runtime/src/services/sale-rule-screens.ts";
import { splitShares } from "../apps/runtime/src/services/sale-rule.ts";
import { heldNetMills, pagesWithAllFans, settleShiftSales, shareMillsOf } from "../apps/runtime/src/services/shift-review.ts";
import { salesOfWork, teamShiftMoney } from "../apps/runtime/src/services/team-shift-sales.ts";

// «Разбор смены»: whose each sale on the shift's pages is. The header must stay «Заработок»'s number; the chat
// labels used to add up every sale of the fan in the shift, a colleague's too (#1058 fixed the header only).

const ME = 1;
const NIKITA = 2;
const SOFIA = 3;

function work(startedAt: string, endedAt: string, page = "ari-1", salesFrom = startedAt): ComputedWork {
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  return {
    kind: "shift", startedAt: start, endedAt: end, ongoing: false, workedMinutes: Math.round((end - start) / 60_000), pauses: [], lastInputAt: end, lastBeatAt: end,
    pages: new Map([[page, 60]]), messages: new Map([[page, 60]]), salesSince: new Map([[page, Date.parse(salesFrom)]]),
  };
}

let nextId = 1;
function sale(occurredAt: string, netMills: number, page = "ari-1"): ShiftSale {
  return {
    transactionId: nextId++, pageId: page === "ari-1" ? 10 : 1, pageLabel: page, platform: "fansly", fanId: nextId, fanRef: `fan${nextId}`,
    fanName: null, kind: "message_purchase", grossMills: netMills, netMills, occurredAt: new Date(occurredAt),
  };
}

describe("settleShiftSales", () => {
  // My night on ari-1 from 21:00; Nikita on ari-1 till 23:00; Sofia on lora-1 all evening.
  const mine = work("2026-11-02T21:00:00Z", "2026-11-03T05:00:00Z");
  const nikita = work("2026-11-02T15:00:00Z", "2026-11-02T23:00:00Z");
  const sofia = work("2026-11-02T15:00:00Z", "2026-11-03T01:00:00Z", "lora-1");
  const colleagues = [{ userId: NIKITA, username: "Nikita", work: nikita }, { userId: SOFIA, username: "Sofia", work: sofia }];

  const alone = sale("2026-11-03T02:00:00Z", 10_000);
  const nikitaWrote = sale("2026-11-02T22:00:00Z", 30_000);
  const nobodyWrote = sale("2026-11-02T22:10:00Z", 4_000);
  const iWrote = sale("2026-11-02T22:20:00Z", 6_000);
  const onLora = sale("2026-11-02T22:30:00Z", 50_000, "lora-1");
  const before = sale("2026-11-02T21:05:00Z", 7_000);
  const sales = [before, nikitaWrote, nobodyWrote, iWrote, onLora, alone];
  // I took ari-1 over at 21:10: the sale at 21:05 is not mine. lora-1 is not my page at all.
  const shift = { ...mine, salesSince: new Map([["ari-1", Date.parse("2026-11-02T21:10:00Z")]]) };
  const held = new Set(salesOfWork(shift, sales).map((one) => one.transactionId));
  const lastWriters = new Map([[nikitaWrote.transactionId, NIKITA], [iWrote.transactionId, ME]]);
  const settled = settleShiftSales({ userId: ME, kind: "shift", sales, held, colleagues, lastWriters });
  const of = (one: ShiftSale) => settled.find((row) => row.sale.transactionId === one.transactionId)!;

  it("gives a sale both shifts hold to the one who last wrote, and to both when neither did", () => {
    expect(of(alone)).toMatchObject({ held: true, verdict: "mine", holder: null });
    expect(of(iWrote)).toMatchObject({ held: true, verdict: "mine", holder: null });
    expect(of(nikitaWrote)).toMatchObject({ held: true, verdict: "theirs", holder: "Nikita" });
    expect(of(nobodyWrote)).toMatchObject({ held: true, verdict: "both", holder: "Nikita" });
  });

  it("names whose shift holds a sale this one does not, or nobody", () => {
    expect(of(onLora)).toMatchObject({ held: false, verdict: "theirs", holder: "Sofia" });
    expect(of(before)).toMatchObject({ held: false, verdict: "theirs", holder: "Nikita" });
    const night = settleShiftSales({ userId: ME, kind: "shift", sales: [before], held: new Set(), colleagues: [], lastWriters: new Map() });
    expect(night[0]).toMatchObject({ held: false, verdict: "none", holder: null });
  });

  it("keeps the header «Заработок»'s: the shift's own sales and the shared ones, never a colleague's", () => {
    expect(heldNetMills(settled)).toBe(alone.netMills + iWrote.netMills + nobodyWrote.netMills);
    const money = teamShiftMoney({
      days: 7,
      now: new Date("2026-11-04T12:00:00Z"),
      shifts: [
        { userId: ME, username: "me", work: shift, held: salesOfWork(shift, sales) },
        { userId: NIKITA, username: "Nikita", work: nikita, held: salesOfWork(nikita, sales) },
        { userId: SOFIA, username: "Sofia", work: sofia, held: salesOfWork(sofia, sales) },
      ],
      lastWriters,
      firstActivity: new Map([[ME, new Date("2026-01-01T00:00:00Z")]]),
    });
    expect(money.chatters.find((one) => one.userId === ME)!.salesNetMills).toBe(heldNetMills(settled));
  });

  it("leaves a look-in its own sales", () => {
    const visit = settleShiftSales({ userId: ME, kind: "visit", sales: [nikitaWrote], held: new Set([nikitaWrote.transactionId]), colleagues, lastWriters });
    expect(visit[0]).toMatchObject({ held: true, verdict: "mine" });
  });
});

// Where a sale came from (2026-11-07): the team credits a PPV to its sender and keeps tips under a post and Campaign
// money apart, while the screen showed one sum. The facts, not a rule: whose it is stays `settleShiftSales`'s.
describe("saleOriginOf", () => {
  const facts = { kind: "message_purchase", ppvSenderId: null, ppvWithoutAuthor: false, postTip: false, campaign: false, lastWriter: null };

  it("goes by the PPV's sender, whoever wrote last", () => {
    expect(saleOriginOf(ME, { ...facts, ppvSenderId: ME, lastWriter: NIKITA })).toBe("own");
    expect(saleOriginOf(ME, { ...facts, ppvSenderId: NIKITA, lastWriter: ME })).toBe("colleague_ppv");
    expect(saleOriginOf(ME, { ...facts, ppvWithoutAuthor: true, lastWriter: ME })).toBe("no_author_ppv");
  });

  it("goes by who last wrote when no PPV says", () => {
    expect(saleOriginOf(ME, { ...facts, kind: "tip", lastWriter: ME })).toBe("own");
    expect(saleOriginOf(ME, { ...facts, kind: "subscription", lastWriter: SOFIA })).toBe("other_wrote");
    expect(saleOriginOf(ME, { ...facts, kind: "tip" })).toBe("nobody_wrote_48h");
    expect(saleOriginOf(ME, { ...facts, lastWriter: ME })).toBe("own");
  });

  it("keeps a tip under a post and a Campaign contribution apart, whoever wrote", () => {
    expect(saleOriginOf(ME, { ...facts, kind: "tip", postTip: true, lastWriter: ME })).toBe("post_tip");
    expect(saleOriginOf(ME, { ...facts, kind: "tip", campaign: true, lastWriter: ME })).toBe("campaign");
  });
});

// A page with fewer than 10 of the chatter's messages showed only the chats they wrote in, though nobody else kept the
// page and its fans waited on them (2026-11-07). Owner, 2026-11-08: then the review shows all its fans; money stays.
describe("pagesWithAllFans", () => {
  const start = Date.parse("2026-11-02T21:00:00Z");
  const end = Date.parse("2026-11-03T05:00:00Z");
  // ari-1 worked (60 messages); 4 on lora-1, which Nikita's shift held then; 3 on lora-2, which Sofia took only after the
  // shift; lora-3 only looked at.
  const mine: ComputedWork = { ...work("2026-11-02T21:00:00Z", "2026-11-03T05:00:00Z"), messages: new Map([["ari-1", 60], ["lora-1", 4], ["lora-2", 3], ["lora-3", 0]]) };
  const colleagues = [
    { userId: NIKITA, username: "Nikita", work: work("2026-11-02T15:00:00Z", "2026-11-02T23:00:00Z", "lora-1") },
    { userId: SOFIA, username: "Sofia", work: work("2026-11-03T06:00:00Z", "2026-11-03T12:00:00Z", "lora-2") },
  ];

  it("shows all the fans of a page nobody else kept, not of one a colleague's shift held", () => {
    expect([...pagesWithAllFans(mine, colleagues, start, end)].sort()).toEqual(["ari-1", "lora-2"]);
  });

  it("shows none for a look-in", () => {
    expect(pagesWithAllFans({ ...mine, kind: "visit" }, colleagues, start, end).size).toBe(0);
  });
});

// A sale the owner split between two people showed whole in «Разбор смены»: the header took the share, the chats, the
// origins and the split took the whole sale. The shift counts its share alone, and the chat names which purchase is split.
describe("shift review: a split sale counts its share", () => {
  type Sale = TeamShiftReviewResponse["sales"][number];
  const at = "2026-12-12T10:00:00.000Z";
  const row = (saleRef: string, netMills: number, shareMills: number | undefined, extra: Partial<Sale> = {}): Sale => ({
    saleRef, at, pageLabel: "page-1", fanRef: "a", fanName: null, chatKey: "a", kind: "ppv", netMills,
    ...(shareMills === undefined ? {} : { shareMills }),
    verdict: "mine", holderName: null, ppvSender: null, ppvSentAt: null, lastWriter: null, writers: [], origin: "own", ...extra,
  });
  const sharesOf = (net: number, percents: readonly number[]) =>
    splitShares(net, percents.map((percent, index) => ({ userId: ME + index, percent }))).map((share) => share.mills);

  it("splits 50/50, 70/30 and an odd mill to the mill, the shares adding up to the sale", () => {
    expect(sharesOf(40_000, [50, 50])).toEqual([20_000, 20_000]);
    expect(sharesOf(10_001, [50, 50])).toEqual([5_001, 5_000]);
    expect(sharesOf(30_000, [70, 30])).toEqual([21_000, 9_000]);
    expect(sharesOf(9_999, [70, 30])).toEqual([6_999, 3_000]);
  });

  it("sums the person's shares of one sale on the shift, once a sale", () => {
    const kept = [
      { transactionId: 7, netMills: 5_001 },
      { transactionId: 8, netMills: 21_000 },
      // Two shares of one sale landing on the same shift (two logins of the person): one sale, its two parts.
      { transactionId: 9, netMills: 3_000 },
      { transactionId: 9, netMills: 1_999 },
    ];
    expect([...shareMillsOf(kept)]).toEqual([[7, 5_001], [8, 21_000], [9, 4_999]]);
  });

  const sales = [
    row("half", 10_001, 5_001),
    row("seventy", 30_000, 21_000, { origin: "colleague_ppv", ppvSender: "writer-a" }),
    row("whole", 12_000, undefined),
    row("theirs", 50_000, undefined, { verdict: "theirs", holderName: "writer-b" }),
  ];
  const data: TeamShiftReviewResponse = {
    shift: {
      userId: ME, username: "me", kind: "shift", startedAt: "2026-12-12T09:00:00.000Z", endedAt: "2026-12-12T17:00:00.000Z", ongoing: false,
      workedMinutes: 480, pauses: [], lastInputAt: at, lastBeatAt: at, pages: [{ pageLabel: "page-1", platform: "fansly", messages: 3, worked: true }],
      salesNetMills: 5_001 + 21_000 + 12_000,
    },
    previousAt: null, nextAt: null, activity: [],
    chats: [{
      key: "a", pageLabel: "page-1", platform: "fansly", conversationRef: "a", fanRef: "a", fanUsername: "a", fanDisplayName: null,
      fanLifetimeNetMills: null, shiftNetMills: 0, earlierHidden: 0, messages: [],
    }],
    sales, beforeSales: [], laterSales: [], waits: [], colleagueSpans: [], follows: [], aiUse: [], unarchived: 0, deleted: 0,
    serverNow: "2026-12-12T18:00:00.000Z",
  };

  it("adds the shares up to the header, by origin too", () => {
    expect(salesSplit(data).netMills).toBe(data.shift.salesNetMills);
    const origins = salesByOrigin(data);
    expect(origins.own).toBe(5_001 + 12_000);
    expect(origins.colleaguePpv).toEqual([{ name: "writer-a", netMills: 21_000 }]);
  });

  it("says the chat's share, each split purchase on its own, a colleague's sale apart", () => {
    const [summary] = summariesOf(data, []);
    expect(summary).toMatchObject({ heldNetMills: 38_001, heldWholeNetMills: 52_001, others: [{ name: "writer-b", netMills: 50_000 }] });
    // A whole purchase and two shared ones in one chat: the shared ones are named, the whole one is not.
    expect(summary!.splits.map((one) => [one.saleRef, one.shareMills, one.netMills])).toEqual([["half", 5_001, 10_001], ["seventy", 21_000, 30_000]]);
    expect(countedSaleMills(sales[0]!)).toBe(5_001);
    expect(countedSaleMills(sales[2]!)).toBe(12_000);
  });
});

// On the switch's edge (review 2026-12, round 3): two logins of one person from the evening of the 10th — A 22:30–01:15
// (the 10th's: the old count, the switch is the 11th) and B 22:15–03:15 (the 11th's: the rule) — both hold a purchase at
// 00:30 the rule gave B. «Смены» and «Разбор смены» settle it by login: nobody wrote — A's old shift keeps it and B counts
// none of it; B wrote last — B's. «Мои смены» took the person's earliest shift, B, and gave it to B while nobody wrote.
describe("a sale two logins of one person hold across the switch: one answer on every screen", () => {
  const A = 1;
  const B = 2;
  const rule = { from: "2026-12-11", live: false };
  const shiftA = work("2026-12-10T22:30:00+03:00", "2026-12-11T01:15:00+03:00");
  const shiftB = work("2026-12-10T22:15:00+03:00", "2026-12-11T03:15:00+03:00");
  const bought = sale("2026-12-11T00:30:00+03:00", 10_001);
  const logins = peopleLoginsOf([
    { userId: A, username: "login-a", personId: 7, displayName: "Person" },
    { userId: B, username: "login-b", personId: 7, displayName: "Person" },
  ]);
  const home = { transactionId: bought.transactionId, kind: "shift" as const, reason: "holder", shares: [{ userId: B, workRef: workRef(B, shiftB), mills: 10_001 }] };

  /** «Смены»: each login's row. */
  const teamOf = (lastWriters: ReadonlyMap<number, number>) => {
    const money = teamShiftMoney({
      days: 2, until: "2026-12-11", now: new Date("2026-12-12T12:00:00+03:00"), lastWriters,
      shifts: [A, B].map((userId) => {
        const one = userId === A ? shiftA : shiftB;
        return { userId, username: `login-${userId}`, work: one, held: salesOfWork(one, [bought]) };
      }),
      firstActivity: new Map([[A, new Date("2026-01-01T00:00:00Z")], [B, new Date("2026-01-01T00:00:00Z")]]),
      rule: { rule, homes: new Map([[bought.transactionId, home]]), sales: new Map([[bought.transactionId, bought]]), visits: [], logins },
    });
    return [A, B].map((userId) => money.chatters.find((one) => one.userId === userId)?.salesNetMills ?? 0);
  };
  /** «Разбор смены»: A's old shift as `settleShiftSales` settles it; B's ruled one keeps the rule's credit but what an old shift counts. */
  const reviewOf = (lastWriters: ReadonlyMap<number, number>) => {
    const settledA = settleShiftSales({
      userId: A, kind: "shift", sales: [bought], held: new Set([bought.transactionId]), lastWriters,
      colleagues: [{ userId: B, username: "login-b", work: shiftB }],
    });
    const holders = [{ userId: A, ruled: ruledWork(rule, shiftA) }, { userId: B, ruled: ruledWork(rule, shiftB) }];
    return [heldNetMills(settledA), oldShiftCounts(holders, lastWriters.get(bought.transactionId) ?? null) ? 0 : 10_001];
  };
  /** «Мои смены»: the person's one decision (`oldSettlementOf` by person): the keeper's old row, else the rule's credit. */
  const ownOf = (lastWriters: ReadonlyMap<number, number>) => {
    const holders = [
      { userId: A, ruled: ruledWork(rule, shiftA), startedAt: shiftA.startedAt, work: shiftA },
      { userId: B, ruled: ruledWork(rule, shiftB), startedAt: shiftB.startedAt, work: shiftB },
    ];
    const settlement = oldSettlementOf(holders, lastWriters.get(bought.transactionId) ?? null, () => "self");
    return [settlement.keeperOf(A)?.work === shiftA ? 10_001 : 0, settlement.oldCounts ? 0 : 10_001];
  };

  it("keeps it on A's old shift when nobody wrote, on B's when B wrote last", () => {
    expect([ruledWork(rule, shiftA), ruledWork(rule, shiftB)]).toEqual([false, true]);
    const nobody = new Map<number, number>();
    expect(teamOf(nobody)).toEqual([10_001, 0]);
    expect(reviewOf(nobody)).toEqual([10_001, 0]);
    expect(ownOf(nobody)).toEqual([10_001, 0]);
    const byB = new Map([[bought.transactionId, B]]);
    expect(teamOf(byB)).toEqual([0, 10_001]);
    expect(reviewOf(byB)).toEqual([0, 10_001]);
    expect(ownOf(byB)).toEqual([0, 10_001]);
  });
});
