import { createHash } from "node:crypto";

import {
  CLIENT_ACTIVITY_LOST_MINUTES, IN_CONVERSATION_MINUTES, fanSourceAnalysisSchema, type FanSourceRow,
} from "@agency_hub_core/contracts";
import {
  listAllAutomatedTexts, listFanReach, listRecentPageAuthors, readWbRows, sourceMembers,
  type Database, type FanReachRow, type RecentPageAuthorRow, type ReviewedLink, type SourceMember, type SourceMembersAsk,
} from "@agency_hub_core/db";
import { autoOpenings, isAutomatedText, MOSCOW_UTC_OFFSET_MS, millsToNumber, moscowDayOfMs, sumMills } from "@agency_hub_core/shared";

import { automaticReview } from "./fan-source-review.ts";
import { contactWork, workFor, type SourceWork } from "./fan-source-work.ts";
import { inConversationOf } from "./in-conversation-rules.ts";

// A traffic source's members as the list, the hold and Workboard's rows have them: read by the page's messages, sends and
// marks (`readSourceFans`), decided for nobody in particular (`sourceFanOf`), given to one login (`sourceFanFor`).

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const time = (at: string) => new Date(at).getTime();
const personal = (kind: string) => kind === "fan" || kind === "us" || kind === "hi";

/** The members with their messages sorted: an unsigned one that opens like an automated text is a mass one. `frequent` — the
 * page's templates (`sourceTemplateFingerprints`). */
export async function readSourceMembers(db: Database, link: ReviewedLink, frequent: readonly string[], ask: SourceMembersAsk): Promise<SourceMember[]> {
  // One after another: Workboard's rows are read on one connection.
  const members = await sourceMembers(db, link, frequent, ask);
  const openings = autoOpenings(await listAllAutomatedTexts(db));
  for (const message of members.flatMap((member) => member.messages)) {
    if (message.kind === "us" && !message.sender && isAutomatedText(message.text.slice(0, 2000), openings)) message.kind = "bulk";
  }
  return members;
}

// The same fingerprint protects editorial advice and a reader's check mark. An edit, a delayed
// capture, a deletion, attribution or payment changes it. A presence signal or a broadcast does not.
export function evidenceVersion(row: SourceMember) {
  const messages = row.messages.filter((m) => m.kind !== "bulk")
    .map((m) => [m.ref, time(m.at), m.kind, m.sender, m.fingerprint]);
  const periods = row.periods.map((p) => [p.started && time(p.started), p.closed && time(p.closed)]);
  const payments = row.payments.map((p) => [time(p.at), p.netMills, p.tip]);
  return createHash("sha256").update(JSON.stringify([row.id, periods, payments, messages, row.status])).digest("hex").slice(0, 32);
}

/** A row of the list before it is anybody's: logins where the reader sees «моё», and no number of one not reviewed. */
export interface SourceFan extends Omit<FanSourceRow, "number" | "online" | "mineToday" | "work"> {
  number: number | null;
  work: SourceWork;
  /** Who wrote to them today, by login. */
  wroteToday: number[];
  /** Who is talking to them now, the newest first. */
  talking: { user: number; name: string }[];
}

export interface SourceFanFacts {
  now: Date;
  /** Null — the page has no such fan, or they deleted their account. */
  reach: FanReachRow | null;
  /** When they were last seen online. */
  online: Date | null;
  /** The page's authors of the last minutes who wrote to them. */
  authors: readonly RecentPageAuthorRow[];
}

/** What is true of the member at `now`, and the moment time alone changes it: all of them are known exactly. Pure. */
export function sourceFanOf(row: SourceMember, facts: SourceFanFacts): { fan: SourceFan; dueAt: Date | null } {
  const { id, ref, name, handle, status, arrival, next } = row;
  const { started, closed } = row.periods.at(-1) ?? { started: null, closed: null };
  const now = facts.now.getTime();
  const visible = row.messages.filter((m) => m.kind !== "deleted");
  const conversation = visible.filter((m) => started && time(m.at) >= time(started)
    && (!closed || time(m.at) < time(closed)) && personal(m.kind));
  const outgoing = conversation.filter((m) => m.kind !== "fan");
  const first = outgoing[0];
  const lastOut = outgoing.at(-1);
  const day = moscowDayOfMs(now);
  const today = outgoing.filter((m) => moscowDayOfMs(time(m.at)) === day);
  const last = conversation.at(-1);
  const version = evidenceVersion(row);
  // A webhook can advance the conversation before the body reaches the archive. Suppress stale
  // advice but keep the evidence signature intact: the missing message might be a broadcast.
  const latest = row.messages.at(-1);
  const awaited = !!row.awaitedUntil && row.awaitedUntil.getTime() > now;
  const archiveBehind = awaited || (!!row.headAt && (!latest || row.headAt.getTime() > time(latest.at))
    && !row.messages.some((m) => m.ref === row.headRef));
  const review = !archiveBehind && row.evidence === version ? fanSourceAnalysisSchema.parse(row.analysis) : null;
  const before = visible.filter((m) => started && time(m.at) < time(started)).length;
  const payments = row.payments.filter((p) => p.netMills > 0).length;
  const waitingSince = !archiveBehind && !closed && last?.kind === "fan"
    ? conversation[conversation.findLastIndex((m) => m.kind !== "fan") + 1]!.at : null;
  const analysis = review ?? automaticReview({ status, started, closed, before, archiveBehind, paid: payments > 0, conversation });
  const work = contactWork(row, conversation, version, analysis, archiveBehind, facts);
  const talking = inConversationOf(facts.authors, 0)[0]?.chatters ?? [];
  const fan: SourceFan = {
    id, ref, name, handle, number: row.number || null, started, closed, status, arrival, next, version,
    lastOut: lastOut?.at ?? null, lastSender: lastOut?.sender ?? null, lastHi: lastOut?.kind === "hi",
    personal: outgoing.filter((m) => m.kind === "us").length, today: today.length > 0,
    wroteToday: [...new Set(today.flatMap((m) => m.author ?? []))].sort((a, b) => a - b),
    work, talking: talking.map((who) => ({ user: who.userId, name: who.name })),
    linked: row.linked.toISOString(),
    basis: !started ? "unknown" : row.multi ? "multi" : row.prior ? "prior" : "single",
    messages: visible.length, before, waitingSince, archiveBehind,
    incoming: conversation.length - outgoing.length, outgoing: outgoing.length,
    last: last?.at ?? null, lastIn: conversation.findLast((m) => m.kind === "fan")?.at ?? null,
    side: !last ? null : last.kind === "fan" ? "fan" : last.kind === "hi" ? "hi" : "us",
    sender: last?.sender ?? null, firstSender: first?.sender ?? null, firstHi: first?.kind === "hi", firstOut: first?.at ?? null,
    netMills: millsToNumber(sumMills(row.payments.map((p) => p.netMills))),
    payments, lastPaid: row.payments.at(-1)?.at ?? null,
    reviewedAt: row.reviewed?.toISOString() ?? null,
    analysisOrigin: review ? "review" : "automatic",
    analysis,
  };
  const moments = [
    row.laterAt, row.awaitedUntil, row.busyUntil, work.until, work.hold?.until,
    today.length > 0 ? (Math.floor((now + MOSCOW_UTC_OFFSET_MS) / DAY) + 1) * DAY - MOSCOW_UTC_OFFSET_MS : null,
    ...facts.authors.flatMap((author) => [
      author.lastSentAt.getTime() + IN_CONVERSATION_MINUTES * MINUTE,
      author.openBeatAt && author.openBeatAt.getTime() + CLIENT_ACTIVITY_LOST_MINUTES * MINUTE,
    ]),
  ].flatMap((at) => (at ? new Date(at).getTime() : [])).filter((at) => at > now);
  return { fan, dueAt: moments.length > 0 ? new Date(Math.min(...moments)) : null };
}

/** The row as this login has it. */
export function sourceFanFor({ wroteToday, talking, work, ...fan }: SourceFan, user: number): Omit<FanSourceRow, "number" | "online"> & { number: number | null } {
  return { ...fan, mineToday: wroteToday.includes(user), work: workFor(work, talking, user) };
}

/** The digests of the page's templates as Workboard's rows were computed by them; a page not computed yet is not there. */
export async function storedSourceTexts(db: Database, pages: readonly number[]): Promise<Map<number, string[]>> {
  const rows = await readWbRows(db, [{ kind: "sourceTexts", keys: pages.map(String) }]);
  return new Map(rows.map((row) => [Number(row.key), (row.doc as { digests: string[] }).digests]));
}

/** The members of a source, or some of them, each with what there is to do. */
export async function readSourceFans(
  db: Database, link: ReviewedLink, frequent: readonly string[], ask: SourceMembersAsk & { online?: ReadonlyMap<number, Date> },
): Promise<{ fan: SourceFan; online: Date | null; dueAt: Date | null }[]> {
  const members = await readSourceMembers(db, link, frequent, ask);
  if (members.length === 0) return [];
  // Reuse «Онлайн»'s cross-channel marks and attempts instead of treating this source as an island.
  const reach = await listFanReach(db, { pageId: link.page, fanIds: members.map((member) => member.fanId) });
  const authors = await listRecentPageAuthors(db, { pageId: link.page, now: ask.now, minutes: IN_CONVERSATION_MINUTES, lostMinutes: CLIENT_ACTIVITY_LOST_MINUTES });
  const reached = new Map(reach.map((one) => [one.fanId, one]));
  return members.map((member) => {
    const online = ask.online === undefined ? member.online : ask.online.get(member.id) ?? null;
    return {
      online, ...sourceFanOf(member, {
        now: ask.now, reach: reached.get(member.fanId) ?? null, online, authors: authors.filter((author) => author.fanRef === member.ref),
      }),
    };
  });
}
