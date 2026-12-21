import { describe, expect, it } from "vitest";
import { indexOf, transcriptOf } from "../apps/workboard/src/screens/review/reviewIndex.ts";
import { project } from "../apps/workboard/src/screens/review/studio/project.ts";
import { windowStats } from "../apps/workboard/src/screens/review/studio/interval.ts";
import { focused, indexed } from "../apps/workboard/src/screens/review/studio/conversation.ts";
import { offsetWindow, stretch } from "../apps/workboard/src/screens/review/studio/useBrush.ts";
import { shiftAuditNumbers, shiftReviewCounts, type ShiftReviewChat, type ShiftReviewMessage, type TeamShiftReviewResponse } from "@agency_hub_core/contracts";
import { chatBusyIn, fanReturnOf, myMessages, pulseOf, reviewWaits, salesByOrigin, salesSplit, summariesOf, totalsOf } from "@agency_hub_core/ui/shiftReview";

// «Разбор смены»: whose a fan's wait is when a page is shared or handed over (2026-11-07). The first version counted
// a colleague's chats, waits and money as the reviewed chatter's.

const at = (time: string) => `2026-11-06T${time}:00.000Z`;

function message(time: string, side: "fan" | "page", by: ShiftReviewMessage["by"], extra: Partial<ShiftReviewMessage> = {}): ShiftReviewMessage {
  return {
    ref: `${time}-${side}-${by ?? "fan"}`, at: at(time), side, text: "hey there", priceMills: null, bought: null, tipMills: null, media: 0,
    inShift: time >= "09:00", by, byName: by === "other" ? "Sofia" : null, mass: false, mine: null, ...extra,
  };
}

function mine(time: string, replySeconds: number | null): ShiftReviewMessage {
  return message(time, "page", "me", {
    mine: { composedWith: "reply", edited: false, origin: "ai", aiShare: 1, aiFeature: "fast-reply", aiText: "hey there", draft: null, replySeconds, repeats: 0, marks: [] },
  });
}

function chat(key: string, messages: ShiftReviewMessage[]): ShiftReviewChat {
  return {
    key, pageLabel: "page-1", platform: "fansly", conversationRef: key, fanRef: key, fanUsername: key, fanDisplayName: null,
    fanLifetimeNetMills: null, shiftNetMills: 0, earlierHidden: 0, messages,
  };
}

const wait = (key: string, since: string, to: string, by: TeamShiftReviewResponse["waits"][number]["by"]) => ({
  chat: key, since: at(since), from: at(since < "09:00" ? "09:00" : since), to: at(to), by,
});

const data: TeamShiftReviewResponse = {
  shift: {
    userId: 1, username: "chatter", kind: "shift", startedAt: at("09:00"), endedAt: at("11:00"), ongoing: false, workedMinutes: 120,
    pauses: [], lastInputAt: at("10:59"), lastBeatAt: at("10:59"), pages: [{ pageLabel: "page-1", platform: "fansly", messages: 3, worked: true }], salesNetMills: 0,
  },
  previousAt: null,
  nextAt: null,
  activity: [],
  chats: [
    // The chatter wrote last, the fan waited, a colleague who was not on the page then answered: the chatter's wait.
    chat("a", [mine("10:00", null), message("10:05", "fan", null), message("10:20", "page", "other")]),
    // The chatter answered, then a colleague wrote, the fan wrote back and the colleague was still on the page at the end.
    chat("b", [message("10:09", "fan", null), mine("10:10", 60), message("10:30", "page", "other"), message("10:31", "fan", null)]),
    // Only a colleague wrote: a colleague's chat.
    chat("c", [message("10:45", "page", "other"), message("10:50", "fan", null), message("10:55", "page", "other")]),
    // A fan waiting from before the shift who did not write in it.
    chat("d", [message("08:00", "fan", null)]),
    // A fan waiting from before the shift who wrote in it, and got no answer.
    chat("e", [message("08:30", "fan", null), message("09:40", "fan", null)]),
  ],
  waits: [
    wait("d", "08:00", "11:00", null),
    wait("e", "08:30", "11:00", null),
    wait("a", "10:05", "10:20", "other"),
    wait("b", "10:09", "10:10", "me"),
    wait("b", "10:31", "11:00", null),
    wait("c", "10:50", "10:55", "other"),
  ],
  sales: [],
  beforeSales: [],
  laterSales: [],
  unarchived: 0,
  deleted: 0,
  serverNow: at("12:00"),
};

describe("shift review: moving a selection through a second wait", () => {
  const thread = chat("same", [
    mine("09:00", null), message("09:01", "fan", null), mine("09:16", 900),
    message("09:18", "fan", null), mine("09:21", 180),
  ]);
  const sample = { ...data, chats: [thread], waits: [
    wait("same", "09:01", "09:16", "me"), wait("same", "09:18", "09:21", "me"),
  ] };
  const waits = reviewWaits(sample);
  const {p, s, c} = project(sample, {
    index:indexOf(sample, waits), waits, transcript:key=>transcriptOf(sample, waits, key),
  }, sample.shift.username);
  const domain: [number,number] = [0,p.points.length];
  const select = (span:[number,number]) => {
    const rows = indexed(c.threads,p,span,{});
    const active = rows[0];
    return { ...windowStats(p,s,span), rows, open:rows.filter(r=>r.pending).length,
      focus:active?.t.messages[focused(active!, "all")]?.ref };
  };

  it("keeps a short open wait in sight after a longer resolved one, then follows the answer", () => {
    const first:[number,number] = [0,20];
    const earlier = select(first);
    expect(earlier).toMatchObject({ open: 1, median: 900, sent: 2, incoming: 2, pace: 1 });
    expect(earlier.focus).toBe(thread.messages[3]!.ref);
    const later = select(offsetWindow(first,3,domain));
    expect(later).toMatchObject({ open: 0, replies: 2, median: 540 });
    const quiet:[number,number] = [19,21];
    expect(select(quiet)).toMatchObject({ incoming: 0, sent: 0, replies: 0, open: 1 });
    expect(select(stretch(quiet, 1, "right", domain))).toMatchObject({ open: 0, replies: 1, median: 180 });
    expect(select(offsetWindow(quiet, 3, domain)).rows).toHaveLength(0);
  });
});

describe("shift review: whose a wait is", () => {
  const waits = reviewWaits(data);
  const summaries = summariesOf(data, waits);
  const totals = totalsOf(data, myMessages(data), summaries, waits);
  const kindOf = (key: string) => summaries.find((summary) => summary.chat.key === key)?.kind;

  it("keeps a wait on the chatter's watch, even when a colleague answered it", () => {
    const a = waits.find((one) => one.chat === "a")!;
    expect(a.his).toBe(true);
    expect(summaries.find((summary) => summary.chat.key === "a")).toMatchObject({ kind: "dialog", longestWaitSeconds: 900, longestWaitAnsweredBy: "Sofia" });
  });

  it("leaves to a colleague the wait after their message while they still write on the page, and a chat only they wrote in", () => {
    expect(waits.filter((one) => one.chat === "b").map((one) => one.his)).toEqual([true, false]);
    expect(kindOf("b")).toBe("dialog");
    expect(kindOf("c")).toBe("colleague");
    expect(totals).toMatchObject({ handedOverUnanswered: 1, colleagueChats: 1, colleagueUnanswered: 0 });
  });

  it("counts a fan from before the shift who wrote in it as unanswered, and a silent one apart", () => {
    expect(kindOf("d")).toBe("waiting");
    expect(kindOf("e")).toBe("dialog");
    expect(totals).toMatchObject({ unanswered: 1, unansweredInherited: 1, waitingSilently: 1 });
    const { p, c } = project(data, {
      index: indexOf(data, waits), waits, transcript: (key) => transcriptOf(data, waits, key),
    }, data.shift.username);
    const rows = indexed(c.threads, p, null, {});
    expect(rows.find(({ t }) => t.key === "d")?.matches).toMatchObject({ handover: true, unanswered: false, queue: false });
    expect(rows.find(({ t }) => t.key === "e")?.matches).toMatchObject({ handover: true, unanswered: true });
    expect(indexed(c.threads, p, [60, 70], {}).some(({ t }) => t.key === "d")).toBe(false);
  });

  it("picks a chat in the minutes its fan is on the queue, not a silent wait from before", () => {
    const from = Date.parse(at("10:00"));
    const to = Date.parse(at("10:10"));
    expect(chatBusyIn(data.chats[4]!, waits, from, to)).toBe(true);
    expect(chatBusyIn(data.chats[3]!, waits, from, to)).toBe(false);
  });
});

// A colleague who sat on the page as the shift began wrote a minute before its start: the first version saw only the
// colleague's messages within the shift, and gave the chatter the fans from the last shift the colleague answered.
describe("shift review: a colleague on the page at the shift's start", () => {
  const handover: TeamShiftReviewResponse = {
    ...data,
    chats: [
      chat("f", [message("08:30", "fan", null), message("08:59", "page", "other"), message("09:30", "page", "other")]),
      chat("g", [message("07:00", "fan", null), message("09:20", "page", "other")]),
    ],
    waits: [wait("g", "07:00", "09:20", "other")],
  };
  const waits = reviewWaits(handover);

  it("leaves to the colleague a wait from the last shift they answered", () => {
    expect(waits[0]!.his).toBe(false);
    expect(summariesOf(handover, waits).find((summary) => summary.chat.key === "g")?.kind).toBe("colleague");
  });
});

// «снова писал за N до ответа» stood under fans who wrote all the while (W6), and was measured from the fan's last
// message: a fan who came back, got nothing and wrote again an hour later read as answered in minutes.
describe("shift review: a fan who came back", () => {
  const fan = (time: string) => message(time, "fan", null);
  const quiet: TeamShiftReviewResponse = {
    ...data,
    chats: [
      chat("q", [fan("09:10"), fan("09:50"), fan("09:51"), mine("09:54", 2640)]),
      chat("w", [fan("09:10"), fan("09:20"), fan("09:30"), fan("09:40"), fan("09:50"), mine("09:54", 2640)]),
      chat("x", [fan("09:05"), fan("09:30"), fan("10:30"), mine("10:33", 5280)]),
    ],
    waits: [wait("q", "09:10", "09:54", "me"), wait("w", "09:10", "09:54", "me"), wait("x", "09:05", "10:33", "me")],
  };
  const back = Object.fromEntries(reviewWaits(quiet).map((one) => [one.chat, fanReturnOf(one)]));

  it("is one who went quiet, not one who kept writing", () => {
    expect(back.q).toEqual({ quietSeconds: 40 * 60, at: Date.parse(at("09:50")), answerSeconds: 4 * 60 });
    expect(back.w).toBeNull();
  });

  it("says the first return, and the answer from it", () => {
    expect(back.x).toEqual({ quietSeconds: 25 * 60, at: Date.parse(at("09:30")), answerSeconds: 63 * 60 });
  });
});

// The pulse drew the fans from past shifts the chatter answered at the start as the shift's own queue, and their waits,
// counted from the start, as slow replies: a peak of 40 and a median line over 10 minutes in the first half hour.
describe("shift review: the pulse keeps the tail of past shifts apart", () => {
  const tail: TeamShiftReviewResponse = {
    ...data,
    chats: [
      // Silent in the shift, answered in it: the tail.
      chat("t", [message("08:00", "fan", null), mine("09:05", 300)]),
      // Waiting from before the shift, wrote in it: on the shift's queue.
      chat("u", [message("08:30", "fan", null), message("09:02", "fan", null), mine("09:06", 360)]),
      // Began waiting in the shift.
      chat("v", [message("09:01", "fan", null), mine("09:03", 120)]),
    ],
    waits: [wait("t", "08:00", "09:05", "me"), wait("u", "08:30", "09:06", "me"), wait("v", "09:01", "09:03", "me")],
  };
  const pulse = pulseOf(tail, reviewWaits(tail));

  it("puts a silent fan from a past shift off the queue, and one who wrote in the shift on it", () => {
    expect(pulse[4]).toMatchObject({ waiting: 1, waitingTail: 1 });
  });

  it("keeps silent past-shift tails off the median while keeping live inherited waits in it across pulse, header, counts, and audit", () => {
    const waits = reviewWaits(tail);
    const counts = shiftReviewCounts(tail, waits);
    const totals = totalsOf(tail, myMessages(tail), summariesOf(tail, waits), waits);
    const audit = shiftAuditNumbers(tail);
    // Chat "t" is silent from before the shift (tailReplies: 1); chat "u" wrote again in-shift (360s) and chat "v" began in-shift (120s).
    expect(pulse[7]).toMatchObject({ replies: 2, replyMedianSeconds: 240, tailReplies: 1 });
    expect(counts).toMatchObject({ replyDelays: [360, 120], tailReplies: 1 });
    expect(totals).toMatchObject({ replies: 2, replyMedianSeconds: 240, tailReplies: 1 });
    expect(audit.total).toMatchObject({ replies: 2, replyMedianSeconds: 240 });
  });
});

describe("shift review: page handover watchTo and co-working colleagueSpans", () => {
  const handoverShift: TeamShiftReviewResponse = {
    ...data,
    shift: {
      ...data.shift,
      startedAt: at("09:00"),
      endedAt: at("12:00"),
      workedMinutes: 180,
      pages: [
        { pageLabel: "ari-1", platform: "fansly", messages: 10, worked: true, watchFrom: at("09:00"), watchTo: at("10:08") },
        { pageLabel: "lora-1", platform: "fansly", messages: 20, worked: true, watchFrom: at("09:00"), watchTo: at("12:00") },
      ],
    },
    colleagueSpans: [
      { pageLabel: "ari-1", name: "Miron", from: at("10:08"), to: at("12:00") },
      { pageLabel: "lora-1", name: "Oleg", from: at("09:00"), to: at("12:00") },
    ],
    chats: [
      // 1. After watchTo on ari-1 (10:20): even though chatter wrote earlier, not his.
      { ...chat("after", [mine("09:30", null), message("10:20", "fan", null)]), pageLabel: "ari-1" },
      // 2. Crossing watchTo within 10-min norm (10:04 -> 10:08 = 4 min): not his.
      { ...chat("short-cross", [mine("09:30", null), message("10:04", "fan", null), message("10:15", "page", "other", { byName: "Miron" })]), pageLabel: "ari-1" },
      // 3. Crossing watchTo past 10-min norm (09:30 -> 10:08 = 38 min): stays his, capped at watchTo (10:08).
      { ...chat("long-cross", [message("09:30", "fan", null), message("10:25", "page", "other", { byName: "Miron" })]), pageLabel: "ari-1" },
      // 4. Chatter answered himself after watchTo: Rule 1 keeps it his.
      { ...chat("self-after", [message("10:30", "fan", null), mine("10:35", 300)]), pageLabel: "ari-1" },
      // 5. Co-working on lora-1: chatter wrote earlier (heldByMe), fan wrote 10:00, Oleg answered 10:04 on Oleg's span -> not his.
      { ...chat("cowork", [mine("09:10", null), message("10:00", "fan", null), message("10:04", "page", "other", { byName: "Oleg" })]), pageLabel: "lora-1" },
    ],
    waits: [
      { chat: "after", since: at("10:20"), from: at("10:20"), to: at("12:00"), by: null },
      { chat: "short-cross", since: at("10:04"), from: at("10:04"), to: at("10:15"), by: "other" },
      { chat: "long-cross", since: at("09:30"), from: at("09:30"), to: at("10:25"), by: "other" },
      { chat: "self-after", since: at("10:30"), from: at("10:30"), to: at("10:35"), by: "me" },
      { chat: "cowork", since: at("10:00"), from: at("10:00"), to: at("10:04"), by: "other" },
    ],
  };

  it("excludes post-handover and short-crossing waits, caps long crossing waits at watchTo, and lets colleagueSpans override stale heldByMe", () => {
    const waits = reviewWaits(handoverShift);
    const byChat = new Map(waits.map((one) => [one.chat, one]));
    expect(byChat.get("after")).toMatchObject({ his: false, heldBy: "Miron" });
    expect(byChat.get("short-cross")).toMatchObject({ his: false, heldBy: "Miron" });
    expect(byChat.get("long-cross")).toMatchObject({ his: true, to: Date.parse(at("10:08")), seconds: 38 * 60 });
    expect(byChat.get("self-after")).toMatchObject({ his: true, seconds: 300 });
    expect(byChat.get("cowork")).toMatchObject({ his: false });
  });
});

type Sale = TeamShiftReviewResponse["sales"][number];
const sale = (chatKey: string | null, netMills: number, verdict: Sale["verdict"], holderName: string | null = null): Sale => ({
  saleRef: `${chatKey}-${netMills}`, at: at("10:00"), pageLabel: "page-1", fanRef: chatKey, fanName: null, chatKey, kind: "ppv", netMills, verdict, holderName,
  ppvSender: null, ppvSentAt: null, lastWriter: null, writers: [], origin: "own",
});

// The chat labels added up every sale of the fan in the shift: a colleague's PPVs in a chat the chatter never wrote in
// stood first under «Больше денег» (2026-11-07; #1058 had fixed the header only).
describe("shift review: whose a chat's money is", () => {
  const sales = [
    sale("a", 12_000, "mine"), sale("a", 4_000, "both", "Sofia"), sale("a", 2_000, "none"),
    sale("c", 303_200, "theirs", "Sofia"),
    sale("b", 9_000, "mine"),
    sale(null, 5_000, "mine"),
  ];
  const money: TeamShiftReviewResponse = {
    ...data,
    shift: { ...data.shift, salesNetMills: 30_000 },
    chats: data.chats.map((one) => ({ ...one, shiftNetMills: sales.filter((x) => x.chatKey === one.key).reduce((sum, x) => sum + x.netMills, 0) })),
    sales,
  };
  const summaries = summariesOf(money, reviewWaits(money));
  const of = (key: string) => summaries.find((summary) => summary.chat.key === key)!;

  it("counts in a chat the sales that count for the chatter, and the rest apart by whose", () => {
    expect(of("a")).toMatchObject({ heldNetMills: 16_000, others: [{ name: null, netMills: 2_000 }] });
    expect(of("c")).toMatchObject({ heldNetMills: 0, others: [{ name: "Sofia", netMills: 303_200 }] });
  });

  it("adds the chats' money and the fans without a chat up to the header", () => {
    const split = salesSplit(money);
    expect(split).toEqual({ netMills: 30_000, bothNetMills: 4_000, withoutChatNetMills: 5_000 });
    expect(summaries.reduce((sum, summary) => sum + summary.heldNetMills, 0) + split.withoutChatNetMills).toBe(money.shift.salesNetMills);
  });
});

// The header was one sum: a colleague's PPV, tips under a post and Campaign money inside it, unseen (2026-11-07).
describe("shift review: where the shift's sales came from", () => {
  const of = (netMills: number, origin: Sale["origin"], extra: Partial<Sale> = {}): Sale => ({ ...sale("a", netMills, "mine"), origin, ...extra });
  const sales = [
    of(10_000, "own"), of(52_000, "colleague_ppv", { ppvSender: "Nikita" }), of(31_200, "colleague_ppv", { ppvSender: "Miron", verdict: "both" }),
    of(8_000, "no_author_ppv"), of(4_000, "other_wrote", { lastWriter: "Sofia" }), of(40_000, "nobody_wrote_48h"),
    of(44_800, "post_tip"), of(148_000, "campaign"),
    of(303_200, "colleague_ppv", { ppvSender: "Nikita", verdict: "theirs", holderName: "Nikita" }),
  ];
  const money: TeamShiftReviewResponse = { ...data, sales, shift: { ...data.shift, salesNetMills: 338_000 } };

  it("splits the sales that count for the chatter by origin, and the parts add up to the header", () => {
    const parts = salesByOrigin(money);
    expect(parts).toEqual({
      own: 10_000, colleaguePpv: [{ name: "Nikita", netMills: 52_000 }, { name: "Miron", netMills: 31_200 }], noAuthorPpv: 8_000,
      otherWrote: [{ name: "Sofia", netMills: 4_000 }], nobodyWrote: 40_000, postTip: 44_800, campaign: 148_000,
    });
    const total = parts.own + parts.noAuthorPpv + parts.nobodyWrote + parts.postTip + parts.campaign
      + [...parts.colleaguePpv, ...parts.otherWrote].reduce((sum, one) => sum + one.netMills, 0);
    expect(total).toBe(salesSplit(money).netMills);
    expect(total).toBe(money.shift.salesNetMills);
  });
});

// Deleted messages were left out whole: a fan who erased the chat a day later turned a dialog into a monologue, and the
// chatter's recalled sends vanished (2026-11-07). Now what the other side could see counts (owner, 2026-11-08).
describe("shift review: deleted messages", () => {
  const deletedAfter = (time: string, seconds: number) => ({ deletedAt: new Date(Date.parse(at(time)) + seconds * 1000).toISOString() });
  const recalled = { ...mine("10:01", null), ref: "10:01-recalled", ...deletedAfter("10:01", 6) };
  const deleted: TeamShiftReviewResponse = {
    ...data,
    chats: [chat("f", [
      // The fan wrote twice and deleted both a day later; then a third time, deleted in 30 s.
      message("10:00", "fan", null, deletedAfter("10:00", 86_400)), message("10:03", "fan", null, deletedAfter("10:03", 86_400)),
      recalled, mine("10:05", 300), message("10:40", "fan", null, deletedAfter("10:40", 30)),
    ])],
    waits: [wait("f", "10:00", "10:05", "me")],
  };
  const waits = reviewWaits(deleted);
  const summary = summariesOf(deleted, waits)[0]!;

  it("counts the fan's messages deleted later and marks them, but not one deleted in seconds", () => {
    expect(summary).toMatchObject({ kind: "dialog", mine: 1, fan: 2, fanDeleted: 2 });
    expect(waits[0]).toMatchObject({ fanWrote: true });
  });

  it("leaves the chatter's send recalled in 6 s out of the shift's messages", () => {
    expect(myMessages(deleted).map((one) => one.message.ref)).toEqual(["10:05-page-me"]);
    expect(totalsOf(deleted, myMessages(deleted), [summary], waits)).toMatchObject({ messages: 1, replies: 1 });
  });
});

describe("shift review: the chatter's own PPVs by one rule (shiftReviewMinePpv)", () => {
  // A mailing's PPV the fan bought, a personal PPV whose price Hub does not know yet, and two priced ones.
  const ppvData: TeamShiftReviewResponse = {
    ...data,
    chats: [
      chat("m", [message("09:10", "fan", null), { ...mine("09:20", null), mass: true, priceMills: 20_000, bought: true }]),
      chat("h", [message("09:30", "fan", null), { ...mine("09:31", 60), pricedHint: true, bought: false }]),
      chat("p", [message("09:40", "fan", null), { ...mine("09:41", 60), priceMills: 10_000, bought: true }, { ...mine("09:45", null), priceMills: 10_005, bought: true }]),
    ],
    waits: [],
  };
  const waits = reviewWaits(ppvData);
  const summaries = summariesOf(ppvData, waits);
  const totals = totalsOf(ppvData, myMessages(ppvData), summaries, waits);
  const audit = shiftAuditNumbers(ppvData);
  const of = (key: string) => summaries.find((summary) => summary.chat.key === key)!;

  it("counts a hinted PPV and never a mailing's, alike in the totals, each chat's «Платные» and the shift audit", () => {
    expect(totals).toMatchObject({ ppvSent: 3, ppvBought: 2 });
    expect([of("m").ppv, of("m").bought, of("h").ppv, of("h").bought, of("p").ppv, of("p").bought]).toEqual([0, 0, 1, 0, 2, 2]);
    expect(summaries.reduce((sum, summary) => sum + summary.ppv, 0)).toBe(totals.ppvSent);
    expect(audit.total).toMatchObject({ ppvSent: 3, ppvBought: 2, massMessages: 1 });
  });

  it("averages the prices Hub knows in whole mills, as the server does", () => {
    expect(totals).toMatchObject({ ppvSentAveragePriceMills: 10_002, ppvBoughtAveragePriceMills: 10_002 });
  });
});
