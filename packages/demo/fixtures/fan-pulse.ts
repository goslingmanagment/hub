import type { FanPulseHistory, FanPulseRow } from "@agency_hub_core/contracts";
import { millsFromDollars, millsToNumber, SPENDER_TIERS, spenderTierOf } from "@agency_hub_core/shared";
import { demoError, hoursAgo, iso, type DemoHandlers, type DemoRequest } from "../core.ts";
import { DEMO_DATA_PAGES, demoFans } from "../world.ts";

function directory({ role, narrow, scenario }: DemoRequest) {
  if (narrow || scenario === "source-guest") return [];
  return DEMO_DATA_PAGES.slice(0, role === "owner" ? undefined : role === "team_lead" ? 4 : 2)
    .map(({ label, platform, modelName, username }) => ({ pageLabel: label, model: modelName, platform, account: username }));
}

function example(page: string, now: Date) {
  // The list and the conversation are separate requests but refer to the same messages.
  const anchor = new Date(now);
  anchor.setUTCMinutes(0, 0, 0);
  const at = (hours: number) => iso(hoursAgo(anchor, hours));
  const lanes = ["personal", "answer", "return", "check", "wait", "return", "hold", "answer", "return", "check"] as const;
  const rows = demoFans(page).slice(0, 94).map((fan, i): FanPulseRow => {
    const member = i + 1;
    const lane = i > 87 ? "archive" : i > 24 && i % 10 === 0 ? "return" : lanes[i % lanes.length]!;
    const lag = lane === "answer" ? 0.3 + i / 3 : lane === "wait" ? 12 : 84 + 23 * (i % 16);
    const lastIn = at(lag), lastOut = at(lane === "answer" ? lag + 8 : lag - 2);
    const grossMills = millsToNumber(millsFromDollars(48 + 1000 * (1 - i / 94) ** 2));
    const author = ["Лев", "Майя", "Павел"][i % 3]!;
    const goal = [0, 5, 6, 9, 10, 14].includes(i) ? at(15 + i) : null;
    const similarTask = i === 9;
    const cue = i === 0 ? "shortTrip" : i === 5 ? "dogOutside" : i === 10 ? "officeParty" : null;
    const asked = lane === "hold" || similarTask || cue === "officeParty";
    return {
      member, ref: fan.platformUserId, conversation: i < 92 ? fan.platformUserId : null, name: fan.displayName, handle: fan.username, rank: i > 91 ? null : member,
      version: String(member), grossMills, subscribed: fan.isSubscriber, seenAt: at(i + 1), checkedAt: at(1),
      account: i > 91 ? "legacy" : i > 87 ? "blocked" : "seen", hasChat: i < 92, partial: false,
      queue: lane === "check" && !goal ? { name: "Проверить диалог", mine: i % 2 === 1, by: i % 2 === 1 ? "Вы" : "Лев", leased: false } : null,
      lastIn, lastOut, author, lastPaid: at(235 + i), lastTip: null,
      lastTaskAt: goal, lastQuestion: asked ? lastOut : null, recentReturn: lane === "answer" && i % 3 === 1,
      daily: Array.from({ length: 14 }, (_, day) => (13 - day < Math.floor(lag / 24) ? 0 : (day * 7 + i) % 12)),
      gaps: [1, 2, 1, 3, 2, 2], median: 2, payMedian: 4, restarts: 5, answered: 3, attempts: lane === "answer" ? 0 : 1,
      personalMessages: lane === "answer" ? 0 : 1, personalQuestions: asked ? 1 : 0,
      signal: lane === "archive" ? "missing" : lane === "answer" || lane === "wait" ? "stable" : lag >= 336 ? "lost" : "fade",
      important: grossMills >= millsToNumber(millsFromDollars(250)),
      reviewAt: grossMills >= millsToNumber(millsFromDollars(250)) ? at(lag - 50) : null, lane,
      caution: null, cue, topic: cue === "dogOutside" ? "pet" : cue === "officeParty" ? "work"
        : lane === "personal" || lane === "return" || similarTask ? "travel" : null,
      topicAt: lane === "personal" || lane === "return" || similarTask ? lastIn : null, verifiedTopic: false,
      window: lane === "personal" ? "rhythm" : null, nextCheck: lane === "wait" ? at(-38) : lane === "personal" ? at(lag - 50) : null,
      fundraiser: goal ? { at: goal, by: author, afterDialogue: goal > lastIn && goal > lastOut, similarTask } : null,
      dispatch: similarTask ? "record" : goal ? "post" : "none", dispatchedAt: similarTask ? null : goal,
      dispatchedBy: goal && !similarTask ? author : null, supportAt: null, acknowledged: false, acknowledgedAt: null, tipReplyAt: null,
      lastByMe: i % 3 === 1 && i < 88 ? lastOut : null,
      shift: ["answer", "personal", "check", "return"].includes(lane), needsAttention: lane === "answer",
      priority: (lane === "answer" ? 950 : lane === "personal" ? 800 : lane === "return" ? 700 : lane === "check" ? 550 : 50) + 94 - i,
      review: i < 15 ? {
        at: at(65), changed: lag < 67 || !!goal, guarded: false, caution: null, disposition: "check", expired: true, scope: "normal",
        checkpoint: { at: at(66), prior: i < 3 ? "now" : "skip", outcome: i < 3 ? null : i % 3 ? "care" : "later",
          first: lag < 66 ? lane === "answer" ? "team" : "fan" : "quiet", fundraiser: lag >= 66 ? goal : null,
          fan: lag < 66 ? lastIn : null, team: lag < 66 ? lastOut : null, author: lag < 66 ? ["Лев", "Майя", "Павел"][i % 3]! : null },
      } : null,
      metrics: {
        active28: 7, days: 7, baseDays: 3, earlyDays: 2, careDays: 5, contactDays: 2,
        upper: 2, regular: true, starts: [3, 2, 1], declining: false, usualReplyMinutes: 45,
        pendingSince: lane === "answer" ? lastIn : null, hour: 19, hourHits: 7, startDays: 10,
        returnGapHours: 76, replyHours: 5, payDays: 4, payThreshold: 8, payDrop: false, lastPurchase: at(235 + i),
        spend30Mills: millsToNumber(millsFromDollars(21)), prior30Mills: millsToNumber(millsFromDollars(16)),
        tip7Mills: 0, lastTipMills: null,
      },
      reason: similarTask || cue === "officeParty" ? "followUp" : lane === "archive" ? "access" : lane === "answer" ? "waiting" : lane === "hold" ? "question"
        : lane === "check" ? "queued" : lane === "wait" ? "recent" : "rhythm",
    };
  });
  return rows;
}

export const fanPulseHandlers: DemoHandlers = {
  fanPulsePages: (request) => ({ pages: directory(request) }),
  fanPulseList: (request) => {
    const page = directory(request).find((p) => p.pageLabel === request.params.pageLabel);
    if (!page) return demoError(404, "not_found", "No such page");
    const rows = example(page.pageLabel, request.now);
    const tiers = SPENDER_TIERS.map(({ name }) => {
      const group = rows.filter((r) => r.rank && spenderTierOf(r.grossMills) === name);
      const extras = name === "Micro" ? 3 : 0;
      return { total: group.length + extras, unavailable: group.filter((r) => r.account !== "seen").length + extras };
    });
    const date = (days: number) => iso(hoursAgo(request.now, 24 * days));
    const week = { observations: 67, silent: 37, fans: 30, pulse: [38, 29], fixed3: [46, 31], fixed7: [28, 22], personal: [36, 24], early: [14, 8] };
    const weeks = [week, { ...week, observations: 72, fans: 32, pulse: [45, 28] }];
    const total = { attempts: 19, replies: 12, members: 11 };
    const windows = [{ group: "all" as const, total, before: { attempts: 10, replies: 7, members: 6 }, after: { attempts: 9, replies: 5, members: 5 } }];
    const paymentTests = [true, false].flatMap((turns) => [0, 3, 7, 10, 14, 21, 30].map((days, index) => {
      const members = 48 - index * 6 - Number(!turns);
      return { days, turns, periods: 72, members, fanFirst: 16 - index * 2, teamFirst: 14 - index * 2, tied: 0,
        quiet: members - 30 + index * 4, paid: 8 - index, replied: 18 - index * 2, earlier: members - 20 + index * 2,
        earlierFirst: 10 - index, later: 20 - index * 2, laterFirst: 6 - index };
    }));
    return { page, rows, asOf: iso(request.now), total: 95, loaded: 95, legacy: 2, legacyTotal: 2, service: 2, awards: 1, zero: 0,
      tiers, calibration: { from: date(60), until: date(2), cut: date(23), sunday: date(3), weeks, windows, paymentTests, excluded: 1 } };
  },
  fanPulseHistory: (request) => {
    const page = directory(request).find((p) => p.pageLabel === request.params.pageLabel);
    const row = page && example(page.pageLabel, request.now).find((r) => String(r.member) === request.params.member);
    if (!row?.hasChat) return demoError(404, "not_found", "No such member");
    const story = row.cue === "dogOutside" ? "My puppy is still nervous outside, but she's doing great at home."
      : row.cue === "officeParty" ? "We've got our company party tomorrow. Finally a night away from spreadsheets!"
      : row.cue === "shortTrip" ? "I'm away for a few days in Lisbon, haven't had a break all year."
      : "I finally booked that trip we talked about!";
    const reply = row.cue === "dogOutside" ? "Training takes time, she'll get there!"
      : row.cue === "officeParty" ? "Is there a dress code?" : row.lastQuestion ? "When are you leaving for the coast?" : "I remember your plans for the coast 🌊";
    const lines: FanPulseHistory["messages"] = [
      { id: "1", at: row.lastIn!, kind: "fan", sender: null, text: story, media: 0, priceMills: null },
      { id: "2", at: row.lastOut!, kind: "us", sender: row.author,
        text: reply, media: 0, priceMills: null },
    ];
    if (row.fundraiser) lines.push({ id: "3", at: row.fundraiser.at, kind: "fundraiser", sender: row.fundraiser.by,
      text: "Here's the link to my birthday goal 🎈", media: 0, priceMills: null });
    return { member: row.member, asOf: iso(request.now), before: null, messages: lines.sort((a, b) => a.at.localeCompare(b.at)) };
  },
};
