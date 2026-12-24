import { shiftRowKey, shiftThresholdLeft, type AccountShiftLiveResponse, type LiveShift } from "@agency_hub_core/contracts";
import { listShiftLivePages, listUserPageAssignmentsForUsers, type ShiftLivePageRow } from "@agency_hub_core/db";
import { shiftLiveAt, shiftPageLabels } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { readPeopleWork } from "./chatter-shifts.ts";
import { requireSessionUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { shiftJobsOf, type ShiftJob } from "./chatter-numbers.ts";
import { loginsOfPersonOf, type LoginGroup } from "./person-logins.ts";
import { livePagesOf, readShiftLiveFacts } from "./shift-live-facts.ts";
import { teamFactsFor } from "./teams.ts";

/**
 * Workboard's five live numbers of the person's own shift going on (`accountShiftLive`, contracts routes-shift-live.ts):
 * who waits for them now, polled each minute while a shift goes on.
 *
 * - A shift going on of any login of the session's person (person-logins.ts; a login of nobody alone).
 * - Its pages are the review's (`shiftJobsOf`: the pages whose every fan it answers for, the handovers, the colleagues),
 *   cut to the pages whose fans the person may see now (`livePagesOf`; the owner — every page).
 * - What waits on them is shift-live-facts.ts's, as «Разбор смены» and «Смены» count it, at this minute; which of it is
 *   late and which fans are named is `shiftLiveAt`'s. Workboard's rows of kind `shiftLive` are made of the same two.
 */

const HOUR_MS = 3_600_000;
/** How far back a shift going on may have begun. */
const RECENT_WORK_HOURS = 26;
const WORK_TAIL_HOURS = 72;

export async function readAccountShiftLive(app: AppContext, principal: AuthPrincipal, now: Date = new Date()): Promise<AccountShiftLiveResponse> {
  requireSessionUser(principal);
  const serverNow = now.toISOString();
  const [me, people] = await Promise.all([loginsOfPersonOf(app.db, principal.user.id), readPeopleWork(app.db, { from: new Date(now.getTime() - WORK_TAIL_HOURS * HOUR_MS), to: now, now, pages: "all" })]);
  // The person's shifts going on: any login of theirs.
  const found = me.userIds.flatMap((userId) => {
    const person = people.get(userId);
    if (person === undefined) return [];
    return person.work.filter((work) => work.kind === "shift" && work.ongoing).map((shift) => ({ userId, username: person.username, shift }));
  });
  if (found.length === 0) return { serverNow, shifts: [] };

  const around = { from: new Date(now.getTime() - RECENT_WORK_HOURS * HOUR_MS), to: now };
  const [{ jobs, openings }, reach] = await Promise.all([
    shiftJobsOf(app.db, { found, everyone: people, around, now }),
    readablePagesOf(app, principal, me),
  ]);
  const pageFacts = new Map((await listShiftLivePages(app.db, [...new Set(jobs.flatMap((job) => job.pages.map((page) => page.id)))]))
    .map((page) => [page.id, page]));
  const context: LiveContext = {
    reach,
    pageFacts,
    now,
  };
  const shifts: LiveShift[] = [];
  // One shift after another: usually there is one.
  for (const job of [...jobs].sort((a, b) => a.shift.startedAt - b.shift.startedAt || a.userId - b.userId)) {
    shifts.push(await liveShiftOf(app, job, openings, context));
  }
  return { serverNow, shifts };
}

/** The pages the person's live block reads (`livePagesOf`); null — every page (the owner). */
async function readablePagesOf(app: Pick<AppContext, "db">, principal: HumanAuthPrincipal, me: LoginGroup): Promise<ReadonlySet<number> | null> {
  if (principal.user.role === "owner") return null;
  const { id } = principal.user;
  const [facts, held] = await Promise.all([
    teamFactsFor(app, principal), listUserPageAssignmentsForUsers(app.db, me.userIds.filter((userId) => userId !== id)),
  ]);
  return livePagesOf(facts, me.personId, [...principal.assignedPageIds.map((pageId) => ({ userId: id, pageId })), ...held]);
}

interface LiveContext {
  /** The pages whose chats the person's block reads (`readablePagesOf`). */
  reach: ReadonlySet<number> | null;
  pageFacts: ReadonlyMap<number, ShiftLivePageRow>;
  now: Date;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** One shift going on: its own line and its blocks as they are now. */
async function liveShiftOf(app: Pick<AppContext, "db">, job: ShiftJob, openings: readonly string[], context: LiveContext): Promise<LiveShift> {
  const start = job.shift.startedAt;
  const head = {
    key: shiftRowKey({ userId: job.userId, startedAt: iso(start) }),
    startedAt: iso(start),
    pages: shiftPageLabels(job.shift),
    threshold: shiftThresholdLeft(job.shift.ifClosedNow),
  };
  // The pages read: the session reaches them.
  const readable = job.pages.flatMap((page) => {
    const fact = context.pageFacts.get(page.id);
    return fact === undefined || (context.reach !== null && !context.reach.has(page.id)) ? [] : [fact];
  });
  return { ...head, ...shiftLiveAt(await readShiftLiveFacts(app.db, job, openings, { now: context.now, readable }), context.now.getTime()) };
}
