import type { FanPulseHistory, FanPulseRow } from "@agency_hub_core/contracts";
import { millsFromDollars, millsToNumber } from "@agency_hub_core/shared";
import { demoError, hoursAgo, iso, type DemoHandlers, type DemoRequest } from "../core.ts";
import { DEMO_DATA_PAGES, demoFans } from "../world.ts";

function directory({ role, narrow, scenario }: DemoRequest) {
  if (narrow || scenario === "source-guest") return [];
  return DEMO_DATA_PAGES.slice(0, role === "owner" ? undefined : role === "team_lead" ? 4 : 2)
    .map(({ label, platform, modelName, username }) => ({ pageLabel: label, model: modelName, platform, account: username }));
}

function example(page: string, now: Date) {
  const at = (hours: number) => iso(hoursAgo(now, hours));
  const lanes = ["personal", "answer", "return", "check", "wait", "return", "hold", "answer", "return", "check"] as const;
  const rows = demoFans(page).slice(0, 94).map((fan, i): FanPulseRow => {
    const member = i + 1;
    const lane = i > 87 ? "archive" : lanes[i % lanes.length]!;
    const lag = lane === "answer" ? 0.3 + i / 3 : lane === "wait" ? 12 : 84 + 23 * (i % 16);
    const lastIn = at(lag), lastOut = at(lane === "answer" ? lag + 8 : lag - 2);
    const grossMills = millsToNumber(millsFromDollars(48 + Math.round(1000 * (1 - i / 94) ** 2)));
    return {
      member, ref: fan.platformUserId, name: fan.displayName, handle: fan.username, rank: i > 91 ? null : member,
      version: String(member), grossMills, subscribed: fan.isSubscriber, seenAt: at(i + 1), checkedAt: at(1),
      account: i > 91 ? "legacy" : i > 87 ? "blocked" : "seen", hasChat: i < 92, partial: false,
      queue: lane === "check" ? { name: "Проверить диалог", mine: i % 2 === 1, by: i % 2 === 1 ? "Вы" : "Лев", leased: false } : null,
      lastIn, lastOut, author: ["Лев", "Майя", "Павел"][i % 3]!, lastPaid: at(235 + i), lastTip: null,
      lastTaskAt: null, lastQuestion: lane === "hold" ? lastOut : null, recentReturn: lane === "answer" && i % 3 === 1,
      daily: Array.from({ length: 14 }, (_, day) => (13 - day < Math.floor(lag / 24) ? 0 : (day * 7 + i) % 12)),
      gaps: [1, 2, 1, 3, 2, 2], median: 2, payMedian: 4, restarts: 5, answered: 3, attempts: lane === "answer" ? 0 : 1,
      signal: lane === "archive" ? "missing" : lane === "answer" || lane === "wait" ? "stable" : lag >= 336 ? "lost" : "fade",
      important: i < 52, reviewAt: i < 52 ? at(lag - 50) : null, lane,
      reason: lane === "archive" ? "access" : lane === "answer" ? "waiting" : lane === "hold" ? "question"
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
    return { page, rows, asOf: iso(request.now), total: 95, loaded: 95, legacy: 2, service: 2, awards: 1, zero: 0 };
  },
  fanPulseHistory: (request) => {
    const page = directory(request).find((p) => p.pageLabel === request.params.pageLabel);
    const row = page && example(page.pageLabel, request.now).find((r) => String(r.member) === request.params.member);
    if (!row?.hasChat) return demoError(404, "not_found", "No such member");
    const lines: FanPulseHistory["messages"] = [
      { id: "1", at: row.lastIn!, kind: "fan", sender: null, text: "I finally booked that trip we talked about!", media: 0, priceMills: null },
      { id: "2", at: row.lastOut!, kind: "us", sender: row.author, text: "I remember your plans for the coast 🌊", media: 0, priceMills: null },
    ];
    return { member: row.member, asOf: iso(request.now), before: null, messages: lines.sort((a, b) => a.at.localeCompare(b.at)) };
  },
};
