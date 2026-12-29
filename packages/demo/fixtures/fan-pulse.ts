import { contactBodySchema, fanPulseDateBodySchema, type FanPulseDate, type FanPulseHistory, type FanPulseQueue, type FanPulseRow } from "@agency_hub_core/contracts";
import { type ContactLine, type ContactReading, type ContactWork, comparePulsePriority, millsFromDollars, millsToNumber, pulseAccessPending, pulseNeedsReview, pulseOnShift, pulsePriority, SPENDER_TIERS, spenderTierOf } from "@agency_hub_core/shared";
import { demoFanAvatar, demoPageAvatar } from "../avatars.ts";
import { demoError, hoursAgo, iso, queryString, type DemoHandlers, type DemoRequest } from "../core.ts";
import { DEMO_DATA_PAGES, demoFans } from "../world.ts";

function directory({ role, scenario }: DemoRequest) {
  if (scenario === "source-guest") return [];
  return DEMO_DATA_PAGES.slice(0, role === "owner" ? undefined : role === "team_lead" ? 4 : 2)
    .map(({ label, platform, modelName, username }) => ({ pageLabel: label, model: modelName, platform, account: username, avatar: demoPageAvatar(label) }));
}

const teamDates = new Map<string, FanPulseDate>();
function example(page: string, now: Date) {
  // The list and the conversation are separate requests but refer to the same messages.
  const anchor = new Date(now);
  anchor.setUTCMinutes(0, 0, 0);
  const at = (hours: number) => iso(hoursAgo(anchor, hours));
  const of = DEMO_DATA_PAGES.find((p) => p.label === page)?.platform === "onlyfans";
  const lanes = ["personal", "answer", "return", "check", "wait", "return", "hold", "answer", "return", "check"] as const;
  const rows = demoFans(page).slice(0, 94).map((fan, i): FanPulseRow => {
    const member = i + 1;
    const lane = i > 85 ? "archive" : i > 24 && i % 10 === 0 ? "return" : lanes[i % lanes.length]!;
    const old = i >= 20 && i % 10 === 3 && lane === "check";
    const overdue = i === 42;
    const lag = old ? 24 * (90 + i) : overdue ? 40 * 24 : lane === "answer" ? 0.3 + i / 3 : lane === "wait" ? 12 : lane === "hold" ? 240
      : i === 0 ? 146 : i === 2 ? 195 : 132 + 23 * (i % 16);
    const receipt = member === 27 || member === 37;
    const lastIn = i === 88 ? at(2) : at(lag), lastOut = at(receipt ? 36 : lane === "answer" ? lag + 8 : lane === "hold" ? 48 : lag - 2);
    const lastPaid = old || overdue ? at(lag + 1) : at(235 + i);
    const order = i === 39;
    const grossMills = millsToNumber(millsFromDollars(48 + 1000 * (1 - i / 94) ** 2));
    const author = ["Лев", "Майя", "Павел"][i % 3]!;
    const goal = [6, 9, 14, 16, 24].includes(i) ? at(15 + i) : null;
    const similarTask = i === 9;
    const cue = i === 0 ? "shortTrip" : i === 5 ? "dogOutside" : i === 10 ? "officeParty" : null;
    const asked = lane === "hold" || similarTask || cue === "officeParty";
    const reminder = i === 3 || i === 4 ? { at: lastIn, kind: "request" as const, due: at(i === 3 ? 5 : -12) } : null;
    const account = i > 91 ? "legacy" : i === 91 ? "deleted" : i === 90 ? "blocked" : i > 87 ? of && i === 88 ? "unknown" : "unchecked" : "seen";
    return {
      reconnect: !!cue && !goal, reminder, avatar: account === "seen" ? demoFanAvatar(fan.platformUserId) : undefined,
      member, ref: fan.platformUserId, conversation: i < 92 && i !== 86 ? fan.platformUserId : null, name: fan.displayName, handle: fan.username, rank: i > 91 ? null : member,
      alias: ["Max", "Alex / Canada", "Theo", undefined, "Sam / New Zealand", "Chris", undefined, "Leo"][i % 8],
      version: String(member), tail: String(member).padStart(16, "0"), grossMills, subscribed: fan.isSubscriber, seenAt: i === 89 ? at(1) : at(i + 1),
      checkedAt: of && i === 88 ? null : of && i === 89 ? at(96) : at(18),
      account,
      hasChat: i < 92 && i !== 86, partial: false,
      access: i >= 86 && i < 92 ? {
        issue: i === 86 ? "noChat" : i === 87 ? of ? "closed" : "unavailable" : i === 91 ? of ? "deleted" : "notFound"
          : i === 90 ? of ? "blocked" : "publicOnly" : of ? i === 89 ? "pageUnavailable" : "omitted" : "missing",
        attemptedAt: at(18), missingSince: (!of && i >= 88 || of && i === 89) ? at(96) : null, publicCheckedAt: !of && i >= 90 ? at(5) : null,
        signal: i === 88 ? "message" : i === 89 ? "online" : null, signalAt: i === 88 ? lastIn : i === 89 ? at(1) : null,
      } : undefined,
      queue: lane === "check" && !old && !goal && !reminder && !order ? {
        name: "Проверить диалог", mine: i % 2 === 1, by: i % 2 === 1 ? "Вы" : "Лев", leased: false,
        timing: { addedAt: at(240), notBefore: i % 3 ? at(-72) : null, endsAt: i % 3 ? at(-48) : null, paused: false },
      } : null,
      lastIn, lastOut, author, lastPaid, lastTip: null, stopAt: null,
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
      window: lane === "personal" ? "rhythm" : null, nextCheck: reminder?.due ?? (lane === "wait" ? at(-38) : cue || lane === "personal" ? at(lag - 50) : null),
      fundraiser: goal ? { at: goal, by: author, afterDialogue: goal > lastIn && goal > lastOut, similarTask } : null,
      dispatch: similarTask ? "record" : goal ? "post" : "none", dispatchedAt: similarTask ? null : goal,
      dispatchedBy: goal && !similarTask ? author : null, supportAt: null, acknowledged: false, acknowledgedAt: null, tipReplyAt: null,
      lastByMe: !old && i % 3 === 1 && i < 88 ? lastOut : null,
      shift: ["answer", "personal", "check", "return"].includes(lane), needsAttention: lane === "answer",
      priority: (lane === "answer" ? 950 : lane === "personal" ? 800 : lane === "return" ? 700 : lane === "check" ? 550 : 50) + 94 - i,
      review: i < 15 ? {
        at: at(65), changed: lag < 67 || !!goal, guarded: false, caution: null, disposition: "check", expired: true, scope: "normal",
        checkpoint: { at: at(66), prior: i < 3 ? "now" : "skip", outcome: i < 3 ? null : i % 3 ? "care" : "later",
          first: lag < 66 ? lane === "answer" ? "team" : "fan" : "quiet", fundraiser: lag >= 66 ? goal : null,
          fan: lag < 66 ? lastIn : null, team: lag < 66 ? lastOut : null, author: lag < 66 ? ["Лев", "Майя", "Павел"][i % 3]! : null },
      } : null,
      metrics: {
        active28: old || overdue ? 0 : 7, days: 7, baseDays: 3, earlyDays: 2, careDays: 5, contactDays: 2,
        upper: 2, regular: true, starts: [3, 2, 1], declining: false, usualReplyMinutes: 45,
        pendingSince: lane === "answer" ? lastIn : null, hour: 19, hourHits: 7, startDays: 10,
        returnGapHours: 76, replyHours: 5, payDays: 4, payThreshold: 8, payDrop: false, lastPurchase: lastPaid,
        spend30Mills: old || overdue ? 0 : millsToNumber(millsFromDollars(7 + (i * 13) % 25)), prior30Mills: old ? 0 : millsToNumber(millsFromDollars(16)),
        tip7Mills: 0, lastTipMills: null,
      },
      reason: reminder ? "reminder" : similarTask || cue === "officeParty" ? "followUp" : lane === "archive" ? "access" : lane === "answer" ? "waiting" : lane === "hold" ? "repeat"
        : order ? "order" : lane === "check" ? "queued" : lane === "wait" ? "recent" : "rhythm",
    };
  });
  for (const row of rows) {
    // Two current conversations, one for replies and the other for manual review.
    if (row.member === 2 || row.member === 14) {
      row.lastIn = row.metrics.pendingSince = at(0);
      row.lastOut = at(1);
      row.needsAttention = true;
      if (row.queue?.timing) row.queue.timing.notBefore = null;
    }
    if (row.lane === "check" && row.reminder) row.needsAttention = true;
    row.signal = row.lane === "archive" ? "missing" : "stable";
    row.reviewAt = null;
    if (!row.reminder && !row.fundraiser && ["hold", "wait", "return", "personal"].includes(row.lane)) {
      const sent = row.lastOut!;
      const retry = row.lane === "hold";
      const other = retry && row.member === 17;
      if (other) row.otherContact = { pageLabel: "demo-2", at: at(24), author: row.author };
      const since = row.otherContact?.at ?? sent;
      const elapsed = (now.getTime() - Date.parse(since)) / 86_400_000;
      const interval = other ? 14 : retry ? 7 : 5;
      const stage = elapsed < interval ? "waiting" : elapsed < 7 ? "watch" : "priority";
      row.contact = { stage, group: "active", days: 6, attempts: other ? 2 : retry ? 1 : 0, since, interval };
      row.nextCheck = row.reviewAt = new Date(Date.parse(since) + interval * 86_400_000).toISOString();
      row.signal = stage === "priority" ? "fade" : stage === "watch" ? "soon" : "stable";
      row.needsAttention = stage === "priority";
      row.priority = (stage === "priority" ? 760 : stage === "watch" ? 540 : 100) - row.member;
      row.reconnect = stage === "priority";
    }
    if (row.lane === "check" && row.lastOut && row.lastOut < at(90 * 24)) {
      const retry = row.member === 24;
      if (retry) row.lastOut = at(30 * 24 + 1);
      row.contact = { stage: "backlog", group: "rare", days: 1, attempts: retry ? 1 : 0, since: row.lastOut, interval: retry ? 30 : 14 };
      row.nextCheck = row.reviewAt = new Date(Date.parse(row.lastOut) + row.contact.interval * 86_400_000).toISOString();
      row.reason = retry ? "repeat" : "noTopic";
      row.signal = "archive";
    }
    if (row.queue?.timing?.notBefore) {
      row.lane = "hold";
      row.shift = false;
      row.nextCheck = null;
    }
    if (row.member === 27 || row.member === 37) {
      row.dispatch = row.member === 27 ? "record" : "pending";
      row.reason = "dispatch";
      row.lastTaskAt = row.lastOut;
      if (row.dispatch === "pending") {
        row.contact = undefined;
        row.author = row.lastByMe = null;
        row.nextCheck = row.reviewAt = null;
      } else row.window = "rhythm";
    }
    if (row.member === 77) {
      row.stopAt = row.lastIn;
      row.lane = "hold";
      row.reason = "boundary";
      row.contact = undefined;
      row.shift = row.reconnect = false;
      row.nextCheck = row.reviewAt = null;
    }
    const teamDate = teamDates.get(page + "/" + row.member);
    if (!teamDate) continue;
    row.teamDate = teamDate;
    row.version += "-" + teamDate.revision;
    if (teamDate.schedule && !row.stopAt && !row.reminder && !row.queue && row.lane !== "answer" && row.lane !== "archive") {
      row.nextCheck = new Date(teamDate.schedule.day + "T00:00:00+03:00").toISOString();
      row.shift = row.nextCheck <= iso(now);
      row.lane = row.shift ? "check" : "wait";
      row.reason = "teamDate";
      row.contact = undefined;
      row.signal = "stable";
      row.reviewAt = null;
      row.needsAttention = row.shift;
      row.reconnect = false;
      row.cue = null;
    }
  }
  for (const row of rows) {
    if (row.shift) {
      row.shift = pulseOnShift(row, now.getTime());
      row.priority = pulsePriority({ ...row, score: row.priority }, row.seenAt, now.getTime());
    }
  }
  return rows;
}

/** Hub's queues (services/fan-pulse.ts `PULSE_QUEUES`) over the demo's rows. */
function queuesOf(rows: readonly FanPulseRow[], now: number): Record<FanPulseQueue, FanPulseRow[]> {
  const at = (value: string | null) => (value === null ? 0 : Date.parse(value));
  const day = 86_400_000;
  const seen = rows.filter((r) => r.account === "seen");
  const whale = (r: FanPulseRow) => spenderTierOf(r.grossMills) === "Whale";
  const risk = seen.filter((r) => r.hasChat && ["fade", "lost", "pay", "quiet", "start", "soon"].includes(r.signal));
  const lane = (name: FanPulseRow["lane"]) => seen.filter((r) => r.lane === name);
  return {
    shift: seen.filter((r) => r.shift), reconnect: seen.filter((r) => r.reconnect), risk, answer: lane("answer"), return: lane("return"), personal: lane("personal"),
    check: seen.filter(pulseNeedsReview),
    all: seen, soon: seen.filter((r) => r.signal === "soon"), whales: seen.filter(whale),
    whaleRisk: risk.filter(whale), afterGoal: seen.filter((r) => whale(r) && r.hasChat && r.signal !== "missing" && !!r.fundraiser?.afterDialogue),
    cohort: rows.filter((r) => !!r.review?.checkpoint), reviewed: rows.filter((r) => !!r.review?.checkpoint?.outcome),
    important: seen.filter((r) => r.important), written: seen.filter((r) => !!r.lastByMe),
    planned: seen.filter((r) => !!r.teamDate?.schedule),
    upcoming: seen.filter((r) => at(r.nextCheck) > now && at(r.nextCheck) <= now + 2 * day), returns: seen.filter((r) => r.recentReturn),
    guard: seen.filter((r) => !!r.caution || r.reason === "boundary" || r.reason === "chargeback"), sent: seen.filter((r) => r.dispatch !== "none"),
    tips: seen.filter((r) => at(r.lastTip) >= now - 7 * day && r.lastTip !== null), tasks: seen.filter((r) => !!r.queue),
    mine: seen.filter((r) => !!r.queue?.mine), pause: seen.filter((r) => r.lane === "hold" || r.lane === "wait"),
    access: rows.filter(pulseAccessPending), channel: seen.filter((r) => r.reason === "access"),
    other: rows.filter((r) => r.account !== "seen" && r.account !== "legacy"), archive: rows.filter((r) => r.account === "legacy"),
  };
}

/** A page's figures, as the directory and a part of its list carry them. */
function figuresOf(rows: readonly FanPulseRow[], now: Date) {
  const queues = queuesOf(rows, now.getTime());
  const counts = Object.fromEntries(Object.entries(queues).map(([name, list]) => [name, list.length])) as Record<FanPulseQueue, number>;
  const tiers = SPENDER_TIERS.map(({ name }) => {
    const group = rows.filter((r) => r.rank && spenderTierOf(r.grossMills) === name);
    const extras = name === "Micro" ? 3 : 0;
    return { total: group.length + extras, unavailable: group.filter((r) => r.account !== "seen").length + extras };
  });
  return {
    queues, counts,
    standing: {
      asOf: iso(now), total: 95, loaded: 95, legacy: 2, legacyTotal: 2, service: 2, awards: 1, zero: 0, tiers,
      fans: rows.length, chats: rows.filter((r) => r.hasChat).length, visibleChats: queues.all.filter((r) => r.hasChat).length,
    },
  };
}

function conversation(row: FanPulseRow) {
  const story = row.stopAt ? "Please stop messaging me."
    : row.reminder ? "Please remind me when the weekend comes, I'll be back from my trip."
    : row.cue === "dogOutside" ? "My puppy is still nervous outside, but she's doing great at home."
    : row.cue === "officeParty" ? "We've got our company party tomorrow. Finally a night away from spreadsheets!"
    : row.cue === "shortTrip" ? "I'm away for a few days in Lisbon, haven't had a break all year."
    : row.member === 8 ? "How was your weekend? I took a few pictures on that trail you told me about, want to see them?"
    : row.member === 12 ? "" : row.member === 18 ? "Are you still around? 👋"
    : row.member % 4 === 1 ? "I finally booked that trip we talked about!"
    : row.member % 4 === 2 ? "Started learning to play the piano again, my neighbours are being very patient."
    : row.member % 4 === 3 ? "We took the dogs up to the lake this morning. They swam the whole way back!"
    : "My parents are coming to visit this weekend. Going to make them my first homemade pizza.";
  const reply = row.stopAt ? "Understood."
    : row.cue === "dogOutside" ? "Training takes time, she'll get there!"
    : row.cue === "officeParty" ? "Is there a dress code?" : row.lastQuestion ? "When are you leaving for the coast?" : "I remember your plans for the coast 🌊";
  const lines: FanPulseHistory["messages"] = [
    { id: "1", at: row.lastIn!, kind: "fan", sender: null, text: story, media: row.member === 12 ? 2 : 0, priceMills: null },
    { id: "2", at: row.lastOut!, kind: "us", sender: row.author,
      text: reply, media: 0, priceMills: null },
  ];
  if (row.fundraiser) lines.push({ id: "3", at: row.fundraiser.at, kind: "fundraiser", sender: row.fundraiser.by,
    text: "Here's the link to my birthday goal 🎈", media: 0, priceMills: null });
  lines.sort((a, b) => a.at.localeCompare(b.at));
  return lines;
}

const entries = new Map<string, ContactWork>();
const teamHands = [{ id: 13, name: "Лев" }, { id: 14, name: "Майя" }];
const stamp = "0".repeat(32);
const contactLines = (row: FanPulseRow) => {
  const lines = conversation(row);
  const fan = lines.find((l) => l.kind === "fan")!;
  const us = lines.find((l) => l.kind === "us")!;
  if (row.member === 6) {
    const ago = (hours: number) => iso(hoursAgo(new Date(fan.at), hours));
    lines.push({ ...fan, id: "6", at: ago(98), text: "You can always message me first, I love our chats." },
      { ...us, id: "7", at: ago(97), text: "I like hearing about the puppy." },
      { ...fan, id: "8", at: ago(48), text: "Hey! We went for our first walk in the park today." },
      { ...us, id: "9", at: ago(47), text: "How did she do outside?" });
  }
  if (row.member === 8) fan.text = "Could I use one of your pictures for my illustration?";
  if (row.member === 19 && us.at > fan.at) us.text = "I’m waiting for your feedback when you have time.";
  if (row.member === 40) us.text = "I'll try to have your video ready in a week.";
  if (row.member === 12) lines.push({ ...lines.find((l) => l.kind === "fan")!, id: "4", text: "What do you think of my new camera?",
    at: iso(new Date(Date.parse(row.lastIn!) - 60_000)), media: 0 });
  if (row.member % 5 === 1) lines.push({ id: "5", kind: "mass", text: "Hello everyone! A little news from me today.",
    at: iso(new Date(Math.max(Date.parse(row.lastOut!), Date.parse(row.lastIn!)) + 1000)), priceMills: null, sender: null, media: 0 });
  return lines.sort((a, b) => a.at.localeCompare(b.at)).map((l) => ({
    ...l, ref: l.id, ...(l.kind === "us" || l.kind === "fan" ? { source: { ref: l.id, stamp } } : {}),
  }));
};

export function demoContact(row: FanPulseRow, page: string, role: string): ContactReading | undefined {
  if (!row.hasChat || row.account !== "seen" || row.access) return;
  const lines = contactLines(row).map((l): ContactLine => ({
    ref: l.id, at: l.at, side: l.kind === "fan" || l.kind === "us" || l.kind === "mass" ? l.kind : "fundraiser",
    author: l.sender, text: l.text, media: l.media,
  }));
  const fan = lines.find((l) => l.ref === "1")!, us = lines.find((l) => l.ref === "2")!;
  const last = lines.at(-1)!;
  const question = lines.find((l) => l.side === "fan" && l.text.includes("?"));
  const work = { ...entries.get(page + "/" + row.member), ...entries.get(page + "/" + row.member + "/" + role) };
  const sentLast = us.at > fan.at;
  const attempts = Date.parse(us.at) - Date.parse(fan.at) >= 12 * 3_600_000 ? 1 : 0;
  const topic = row.stopAt || question ? undefined : row.cue === "officeParty" ? "work" : row.cue === "shortTrip" ? "travel" :
    row.cue === "dogOutside" || row.member % 4 === 3 ? "pet" : row.member % 4 === 1 ? "travel" : row.member % 4 === 2 ? "hobby" : "food";
  return {
    lines, latest: sentLast ? "us" : "fan", work,
    ...(row.member === 6 && {
      welcome: { kind: "welcome", ref: "6", next: "7" },
      exchanges: { fanTexts: 3, days: 3, balanced: 0, returns: 2, afterQuestion: 1, example: { ref: "8", reply: "9" } },
    }),
    ...(row.member === 19 && sentLast && { prompt: { ref: us.ref, kind: "feedback" } }),
    ...(row.member === 40 && { promise: { ref: "2", kind: "try", timing: "relative" } }),
    ...(row.member === 10 && row.fundraiser && { task: { at: row.fundraiser.at } }),
    ...(row.fundraiser && { fundraiser: "3" }),
    ...(row.otherContact && { branches: [{ pageLabel: row.otherContact.pageLabel, side: "fan", at: row.otherContact.at, outside: true }] }),
    fan: { last: fan.ref, count: row.member === 12 ? 2 : 1, media: fan.media, questions: question ? 1 : 0, since: question?.at ?? fan.at,
      ...(question && { question: question.ref }), ...(fan.media && { attachment: fan.ref }) },
    us: { last: us.ref, count: 1, media: 0, questions: us.text.includes("?") ? 1 : 0, since: us.at },
    ...(us.text.includes("?") && { asked: { ref: us.ref, kind: "personal", match: sentLast ? "none" : "unclear", ...(!sentLast && { reply: fan.ref }) } }),
    ...(last.side === "mass" || last.side === "fundraiser" ? { other: last.ref } : {}),
    ...(topic && { topic: { kind: topic, ref: fan.ref, ...(sentLast && { next: us.ref }), ...(row.member === 6 && { discussed: us.ref }) } }),
    ...(row.stopAt && { distance: { kind: "stop", ref: fan.ref } }),
    ...(row.reason === "order" && { order: true }),
    ...(row.reminder && { request: { kind: "request", ref: fan.ref, day: row.reminder.due.slice(0, 10) } }),
    nuances: row.member === 8 ? [{ ref: fan.ref, kind: "permission" }] : [],
    questions: sentLast && us.text.includes("?") ? 1 : 0, attempts, starts: attempts ? [us.at] : [],
  };
}

export const fanPulseHandlers: DemoHandlers = {
  fanContactHands: () => ({ hands: teamHands }),
  fanContact: (request) => {
    const { change, revision: prev } = contactBodySchema.parse(request.body);
    const page = directory(request).find((p) => p.pageLabel === request.params.pageLabel);
    const row = page && example(page.pageLabel, request.now).find((r) => String(r.member) === request.params.member);
    const reading = page && row && demoContact(row, page.pageLabel, request.role);
    if (!page || !row || !reading) return demoError(404, "not_found", "No such chat");
    const { slot } = change;
    if ((reading.work[slot]?.revision ?? 0) !== prev) return demoError(409, "conflict", "Check the latest revision");
    const key = page.pageLabel + "/" + row.member + (slot === "seen" || slot === "remind" ? "/" + request.role : "");
    const work = entries.get(key) ?? {};
    const revision = prev + 1;
    const common = { revision, by: "Вы", at: iso(request.now) };
    const byRef = (ref: string) => reading.lines.find((l) => l.ref === ref)!;
    switch (change.slot) {
      case "holder":
        work.holder = { ...common, active: !!change.to, mine: change.to === "me", page: page.pageLabel,
          name: change.to === "me" ? "Вы" : teamHands.find((h) => h.id === change.to)?.name ?? null };
        break;
      case "remind": work.remind = { revision, ...(change.day && { day: change.day }) }; break;
      case "seen": work.seen = { revision, ...(change.basis && { basis: change.basis }) }; break;
      case "boundary": {
        const rule = change.rule;
        work.boundary = { ...common, page: page.pageLabel, ...(rule && { condition: rule.condition, memo: rule.memo,
          ...(rule.condition === "pause" ? { day: rule.day } : { line: byRef(rule.source.ref) }) }) };
        break;
      }
      default: {
        const note = change.note;
        work[change.slot] = { ...common, ...(note && { line: byRef(note.source.ref),
          ...(note.memo && { memo: note.memo }), ...(note.day && { day: note.day }) }) };
      }
    }
    entries.set(key, work);
    return { revision };
  },
  fanPulseDate: (request) => {
    const body = fanPulseDateBodySchema.parse(request.body);
    const page = directory(request).find((p) => p.pageLabel === request.params.pageLabel);
    const row = page && example(page.pageLabel, request.now).find((r) => String(r.member) === request.params.member);
    if (!page || !row || row.conversation !== body.conversation) return demoError(404, "not_found", "No such chat");
    if ((row.teamDate?.revision ?? 0) !== body.revision) return demoError(409, "conflict", "Date changed");
    const revision = body.revision + 1;
    teamDates.set(page.pageLabel + "/" + row.member, { revision, schedule: body.schedule });
    return { revision };
  },
  fanPulsePages: (request) => ({
    pages: directory(request).map((page) => {
      const { counts, standing } = figuresOf(example(page.pageLabel, request.now), request.now);
      return { ...page, counts, standing };
    }),
  }),
  fanPulseList: (request) => {
    const page = directory(request).find((p) => p.pageLabel === request.params.pageLabel);
    if (!page) return demoError(404, "not_found", "No such page");
    const rows = example(page.pageLabel, request.now);
    const { queues, counts, standing } = figuresOf(rows, request.now);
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
    const reach = request.role === "owner" ? {
      from: date(30), eligible: 82, priority: rows.filter((r) => r.contact?.stage === "priority").length,
      waiting: rows.filter((r) => r.contact?.stage === "waiting").length,
      backlog: rows.filter((r) => r.contact?.stage === "backlog").length, archiveChecks: 0,
      total: { fans: 30, attempts: 43, replies: 21, returned: 18, pending: 4 },
      team: [
        { name: "Лев", fans: 16, attempts: 19, replies: 10, returned: 9, pending: 1 },
        { name: "Майя", fans: 17, attempts: 22, replies: 11, returned: 10, pending: 2 },
        { name: null, fans: 2, attempts: 2, replies: 0, returned: 0, pending: 1 },
      ],
    } : undefined;
    const calibration = { reach, from: date(60), until: date(2), cut: date(23), sunday: date(3), weeks, windows, paymentTests, excluded: 1,
      restarts: { sparse: { attempts: 13, replies: 4, members: 11 }, occasional: { attempts: 18, replies: 8, members: 16 }, frequent: total } };
    const [queue, limit, cursor] = ["queue", "limit", "cursor"].map((name) => queryString(request, name));
    if (queue === undefined && limit === undefined && cursor === undefined) {
      const { fans: _fans, chats: _chats, visibleChats: _visible, ...whole } = standing;
      return { page, ...whole, rows, calibration };
    }
    // The demo's cursor is the place in the queue; Hub signs its own.
    const name = (queue ?? "all") as FanPulseQueue;
    const list = [...queues[name] ?? []].sort(comparePulsePriority);
    const from = Number(cursor ?? 0);
    const to = from + Number(limit ?? 50);
    return { page, ...standing, counts, queue: name, matched: list.length, rows: list.slice(from, to),
      calibration: cursor === undefined ? calibration : null, next: to < list.length ? String(to) : null };
  },
  fanPulsePreviews: (request) => {
    const page = directory(request).find((p) => p.pageLabel === request.params.pageLabel);
    if (!page) return demoError(404, "not_found", "No such page");
    const members = new Set(queryString(request, "members")?.split(",").map(Number));
    const messages = example(page.pageLabel, request.now).flatMap((row) => {
      if (!members.has(row.member) || !row.conversation) return [];
      const { at, kind, sender, text, media } = conversation(row).at(-1)!;
      return [{ member: row.member, conversation: row.conversation, at, kind, sender, text, media }];
    });
    return { messages };
  },
  fanPulseHistory: (request) => {
    const page = directory(request).find((p) => p.pageLabel === request.params.pageLabel);
    const row = page && example(page.pageLabel, request.now).find((r) => String(r.member) === request.params.member);
    if (!row?.hasChat) return demoError(404, "not_found", "No such member");
    if (queryString(request, "contact") === "1") return { member: row.member, asOf: iso(request.now), before: null, messages: contactLines(row) };
    const lines = conversation(row);
    // The first reply spans two slices so the reader can go back across a day boundary.
    if (row.member === 2) {
      const earlier = [
        "Did you ever find that photo of the lighthouse?",
        "Yes! It was on the old camera after all.",
        "That's the one. The little house with the blue door is still there.",
        "You know the place?",
        "My grandad used to take us there in the summer. We'd leave before sunrise to catch the first ferry.",
        "That sounds like a good reason to get up early ☀️",
        "I've actually been thinking about going back.",
        "Just for the weekend?",
        "Maybe a week if I can get the time off. I want to walk the whole coast this time.",
        "Take the camera with you!",
        "Already packed it 📷",
        "I'll be expecting a picture of that blue door",
        "Deal. I should hear about my dates tomorrow.",
      ];
      const start = Date.parse(row.lastOut!) - 24 * 3_600_000;
      lines.unshift(...earlier.map((text, i): FanPulseHistory["messages"][number] => ({
        id: String(10 + i), at: new Date(start + i * 120_000).toISOString(),
        kind: i % 2 ? "us" : "fan", sender: i % 2 ? row.author : null, text, media: i === 1 ? 1 : 0, priceMills: null,
      })));
      for (const index of [9, 10]) {
        lines[index] = { ...lines[index]!, kind: "deleted", originalKind: index === 9 ? "us" : "fan" };
      }
      const split = 5;
      const older = queryString(request, "before") === lines[split]!.id;
      return { member: row.member, asOf: iso(request.now), before: older ? null : lines[split]!.id,
        messages: older ? lines.slice(0, split) : lines.slice(split) };
    }
    return { member: row.member, asOf: iso(request.now), before: null, messages: lines };
  },
};
