import type { PulseAccount, PulseChat, PulseTalk } from "@agency_hub_core/db";
import type { WbPulseContacts } from "@agency_hub_core/shared";

import { DAY, ms } from "./fan-pulse-metrics.ts";
import type { PulseScored } from "./fan-pulse-rules.ts";

/** The team's first word to a fan silent for three days, by who signed it, and what came of it in the three days after. */
export interface ContactTry { by: string | null; came: "reply" | "silence" | "pending" }

/** How far back the tries are counted. */
const WINDOW = 30 * DAY;

/** Include the silence needed to recognise a first contact right at the start of the report. */
export const contactHistoryStart = (midnight: number) => midnight - WINDOW - 3 * DAY;

/** An observed reply is not necessarily caused by the send. Count the first message of the
 * series once, even if a colleague adds to it. An unsigned series belongs only to the team.
 * The 72-hour observation window is independent of the longer operational reminders.
 * A fan's own part of the report as of `now`; null — what is known of the chat is not enough. */
export function contactTries(a: PulseAccount, talk: PulseTalk | PulseChat | undefined,
  fan: Pick<PulseScored, "account" | "signal" | "reason">, now: number): ContactTry[] | null {
  const from = now - WINDOW;
  const paid = ms(a.firstPaid);
  if (fan.account !== "seen" || fan.signal === "missing" || fan.reason === "history" || !talk || !paid || a.incomplete || a.history !== "complete") return null;
  const since = contactHistoryStart(now);
  if (talk.partial && (talk.events[0]?.[0] ?? now) > since
    || a.missingTimes?.some((at) => at === null || at >= since)
    || talk.events.some((e) => e[5] && e[0] >= since)) return null;
  const tries: ContactTry[] = [];
  let last = Math.max(ms(a.olderIn), ms(a.olderOut?.at));
  let observed: { since: number; one: ContactTry } | undefined;
  for (const [at, kind, author, , priced, , empty, linked] of talk.events) {
    if (at > now) break;
    if (observed && at > observed.since + 3 * DAY) observed = undefined;
    if (kind === "bulk" || kind === "fundraiser") continue;
    if (kind === "in" && observed && at > observed.since) {
      observed.one.came = "reply";
      observed = undefined;
    }
    if (kind === "out" && at >= from && at - Math.max(last, paid) >= 3 * DAY && !priced && !empty && !linked) {
      observed = { since: at, one: { by: author, came: "silence" } };
      tries.push(observed.one);
    }
    last = at;
  }
  if (observed && observed.since + 3 * DAY > now) observed.one.came = "pending";
  return tries;
}

/** The report of a page: every fan's tries (`contactTries`) added up, the whole team's and each one's. */
export function contactReport(fans: ReadonlyArray<readonly ContactTry[]>, now: number): WbPulseContacts {
  const figures = (own: ReadonlyArray<readonly ContactTry[]>) => {
    const count = (came: ContactTry["came"]) => own.reduce((sum, tries) => sum + tries.filter((one) => one.came === came).length, 0);
    return {
      attempts: own.reduce((sum, tries) => sum + tries.length, 0), fans: own.filter((tries) => tries.length > 0).length,
      replies: count("reply"), returned: own.filter((tries) => tries.some((one) => one.came === "reply")).length, pending: count("pending"),
    };
  };
  const names = [...new Set(fans.flatMap((tries) => tries.map((one) => one.by)))].sort((a, b) => (a ?? "").localeCompare(b ?? "", "ru"));
  return {
    from: new Date(now - WINDOW).toISOString(), eligible: fans.length, total: figures(fans),
    team: names.map((name) => ({ name, ...figures(fans.map((tries) => tries.filter((one) => one.by === name))) })),
  };
}
