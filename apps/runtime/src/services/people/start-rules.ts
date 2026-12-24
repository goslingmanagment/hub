import { PERSON_START_STEPS, PERSON_START_STUCK_HOURS, type PersonStart, type PersonStartStepId } from "@agency_hub_core/contracts";
import {
  listPersonFirstActiveMinutes,
  listPersonInvitesUsed,
  listPersonLoginStates,
  listPersonPayoutWritten,
  listPersonStartDevices,
  listPersonStartPages,
  type Database,
  type PersonFirstActiveMinuteRow,
  type PersonLoginStateRow,
  type PersonRow,
  type PersonStartDeviceRow,
  type PersonStartPageRow,
} from "@agency_hub_core/db";

/**
 * «Начало» as a rule: the facts of a newcomer's way and what they add up to at a moment. The doors are start.ts, the pass
 * of the owner's matters start-tick.ts; Workboard's rows of people are computed by it too.
 */

const HOUR_MS = 3_600_000;

/** What the steps close by, of one person. */
export interface StartFacts {
  /** The logins that can sign in: not disabled, not deleted. */
  logins: PersonLoginStateRow[];
  /** Device sign-ins of those logins, oldest first. */
  devices: PersonStartDeviceRow[];
  /** Pages opened to those logins (one row a page). */
  pages: PersonStartPageRow[];
  /** The earliest active minute of those logins. */
  firstActive: PersonFirstActiveMinuteRow | null;
  /** When an invitation of those logins was first used. */
  inviteUsedAt: Date | null;
  /** Since when it stands written where to pay them; null — not written. What is written is not here: it is asked for apart. */
  payoutWrittenAt: Date | null;
}

export const EMPTY_FACTS: StartFacts = { logins: [], devices: [], pages: [], firstActive: null, inviteUsedAt: null, payoutWrittenAt: null };

/** A chatter of the registry not working yet (invited or set up): «Начало» is theirs. */
export function isNewcomerRow(row: Pick<PersonRow, "kind" | "role" | "state">): boolean {
  return row.kind === "human" && row.role === "chatter" && (row.state === "invited" || row.state === "set_up");
}

/** A working chatter is a newcomer this long after their first minute in the extension. */
export const FIRST_WEEK_MS = 7 * 24 * HOUR_MS;

/** Whether «Команда → Новички» has them at `now`: not working yet, or in their first week. Pure. */
export function inFirstWeek(row: Pick<PersonRow, "kind" | "role" | "state">, facts: Pick<StartFacts, "firstActive">, now: Date): boolean {
  if (isNewcomerRow(row)) return true;
  return row.kind === "human" && row.role === "chatter" && row.state === "working"
    && facts.firstActive !== null && now.getTime() - facts.firstActive.minute.getTime() < FIRST_WEEK_MS;
}

/** «Начало» as someone who sees these pages alone (null — every one) may see it: the pages opened and where they first worked. Pure. */
export function startOnPages<Start extends Pick<PersonStart, "pages" | "firstActivity">>(
  start: Start | null, facts: { pages: readonly { pageId: number; label: string }[]; firstActive: { pageId: number } | null }, seen: ReadonlySet<number> | null,
): Start | null {
  if (start === null || seen === null) return start;
  const labels = new Set(facts.pages.filter((page) => seen.has(page.pageId)).map((page) => page.label));
  return {
    ...start,
    pages: start.pages.filter((page) => labels.has(page.pageLabel)),
    firstActivity: facts.firstActive !== null && seen.has(facts.firstActive.pageId) ? start.firstActivity : null,
  };
}

/** The facts of many people, read once for all of them. */
export async function loadStartFacts(db: Database, rows: readonly PersonRow[]): Promise<Map<number, StartFacts>> {
  const facts = new Map<number, StartFacts>();
  if (rows.length === 0) return facts;
  const personIds = rows.map((row) => row.id);
  // In turn, not Promise.all: inside a transaction they share one connection.
  const logins = (await listPersonLoginStates(db, personIds)).filter((login) => login.disabledAt === null && login.deletedAt === null);
  const personOf = new Map(logins.map((login) => [login.userId, login.personId]));
  const userIds = [...personOf.keys()];
  const devices = await listPersonStartDevices(db, userIds);
  const pages = await listPersonStartPages(db, userIds);
  const minutes = await listPersonFirstActiveMinutes(db, userIds);
  const invites = await listPersonInvitesUsed(db, userIds);
  const payouts = await listPersonPayoutWritten(db, personIds);
  for (const row of rows) facts.set(row.id, { ...EMPTY_FACTS, logins: [], devices: [], pages: [] });
  const of = (userId: number) => facts.get(personOf.get(userId) ?? -1);
  for (const login of logins) facts.get(login.personId)?.logins.push(login);
  for (const device of devices) of(device.userId)?.devices.push(device);
  for (const page of pages) {
    const mine = of(page.userId);
    if (mine && !mine.pages.some((one) => one.pageId === page.pageId)) mine.pages.push(page);
  }
  for (const minute of minutes) {
    const mine = of(minute.userId);
    if (mine && (mine.firstActive === null || minute.minute < mine.firstActive.minute)) mine.firstActive = minute;
  }
  for (const invite of invites) {
    const mine = of(invite.userId);
    if (mine && (mine.inviteUsedAt === null || invite.usedAt < mine.inviteUsedAt)) mine.inviteUsedAt = invite.usedAt;
  }
  for (const payout of payouts) {
    const mine = facts.get(payout.personId);
    if (mine) mine.payoutWrittenAt = payout.writtenAt;
  }
  return facts;
}

function earliest(dates: readonly Date[]): Date | null {
  let best: Date | null = null;
  for (const one of dates) if (best === null || one < best) best = one;
  return best;
}

/**
 * The way as Hub sees it now. Null — nothing to show: not a human, or no
 * login that can sign in. A step closes by its fact; `since` is when the
 * person came to where they stand — the invitation while it is not opened,
 * then its use (or the record, for a password set otherwise) and every step
 * before the current one closing, whichever is last.
 */
export function personStart(row: PersonRow, facts: StartFacts, now: Date): PersonStart | null {
  if (row.kind !== "human" || facts.logins.length === 0) return null;
  const signedUp = facts.logins.some((login) => login.hasPassword);
  const firstDevice = facts.devices[0] ?? null;
  const signedIn = (device: PersonStartDeviceRow) => device.revokedAt === null && device.expiresAt > now;
  const shownDevice = facts.devices.findLast(signedIn) ?? facts.devices.at(-1) ?? null;
  const doneAt: Record<PersonStartStepId, Date | null> = {
    install: firstDevice?.createdAt ?? null,
    extension: firstDevice?.createdAt ?? null,
    pages: earliest(facts.pages.map((page) => page.assignedAt)),
    activity: facts.firstActive?.minute ?? null,
    payout: facts.payoutWrittenAt,
  };
  const steps = PERSON_START_STEPS.map((step) => ({ step, done: doneAt[step] !== null, doneAt: doneAt[step]?.toISOString() ?? null }));
  const currentIndex = steps.findIndex((step) => !step.done);
  const current = currentIndex === -1 ? null : PERSON_START_STEPS[currentIndex]!;
  let since: Date | null = null;
  if (current !== null) {
    since = row.createdAt;
    if (signedUp) {
      if (facts.inviteUsedAt && facts.inviteUsedAt > since) since = facts.inviteUsedAt;
      for (const step of PERSON_START_STEPS.slice(0, currentIndex)) {
        const at = doneAt[step];
        if (at && at > since) since = at;
      }
    }
  }
  const newcomer = isNewcomerRow(row);
  // A page is the owner's to open, and that has its own matter: being without one is no person's standing still.
  const waitsForOwner = signedUp && current === "pages";
  const stuck = newcomer && since !== null && !waitsForOwner && now.getTime() - since.getTime() >= PERSON_START_STUCK_HOURS * HOUR_MS;
  return {
    newcomer,
    signedUp,
    steps,
    done: steps.filter((step) => step.done).length,
    total: steps.length,
    current,
    since: since?.toISOString() ?? null,
    stuck,
    extension: shownDevice ? { label: shownDevice.label, signedInAt: shownDevice.createdAt.toISOString(), active: signedIn(shownDevice) } : null,
    pages: facts.pages.map((page) => ({ pageLabel: page.label, platform: page.platform, modelName: page.modelName })),
    firstActivity: facts.firstActive ? { at: facts.firstActive.minute.toISOString(), pageLabel: facts.firstActive.pageLabel } : null,
  };
}

/** The moments `personStart` may answer something else at with no change of the facts: a newcomer is stuck, a sign-in ends. */
export function personStartTurns(row: PersonRow, facts: StartFacts, now: Date): Date[] {
  const since = personStart(row, facts, now)?.since ?? null;
  return [
    ...(since === null ? [] : [new Date(Date.parse(since) + PERSON_START_STUCK_HOURS * HOUR_MS)]),
    ...facts.devices.map((device) => device.expiresAt),
  ];
}
