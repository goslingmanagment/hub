// Page management (docs/plans/2026-12-10-page-management): the vocabulary shared by Hub's service, its doors and its
// screens — the kinds of a change, the states of a change, a step and a set, and the floors and ceilings of the pace
// at which a page's face changes. The live quotas (the global switch, writes a day) are the config's
// (`pageManageEnabled`, `pageManageDailyLimit`); what is here no setting may cross.

/** What one change of a page changes. */
export const PAGE_CHANGE_KINDS = ["display_name", "bio", "tags", "automated_message", "tier", "tier_order", "wall", "wall_order", "pins"] as const;
export type PageChangeKind = (typeof PAGE_CHANGE_KINDS)[number];

export const PAGE_CHANGE_SET_STATUSES = ["draft", "approved", "running", "applied", "stopped", "discarded"] as const;
export type PageChangeSetStatus = (typeof PAGE_CHANGE_SET_STATUSES)[number];

export const PAGE_CHANGE_STATUSES = [
  "draft", "approved", "pre_reading", "waiting_think_time", "writing", "verifying",
  "applied", "stale", "rejected", "unknown", "refused", "held", "discarded",
] as const;
export type PageChangeStatus = (typeof PAGE_CHANGE_STATUSES)[number];

/** A change still holds its entity (one open change per page and entity). */
export const PAGE_CHANGE_OPEN_STATUSES: readonly PageChangeStatus[] = ["draft", "approved", "pre_reading", "waiting_think_time", "writing", "verifying", "unknown", "held"];
/** A change that is over: nothing of it will be written. */
export const PAGE_CHANGE_FINISHED_STATUSES: readonly PageChangeStatus[] = ["applied", "stale", "rejected", "refused", "discarded"];

export const PAGE_CHANGE_STEP_STATES = [
  "pending", "pre_reading", "waiting", "sending", "verifying",
  "applied", "already_matched", "stale", "rejected", "unknown", "refused", "held", "skipped",
] as const;
export type PageChangeStepState = (typeof PAGE_CHANGE_STEP_STATES)[number];
export const PAGE_CHANGE_STEP_DONE: readonly PageChangeStepState[] = ["applied", "already_matched"];
export const PAGE_CHANGE_STEP_FINISHED: readonly PageChangeStepState[] = ["applied", "already_matched", "stale", "rejected", "refused", "skipped"];

/** Who prepared a set (`rollback` only from a set it undoes, by the server). */
export const PAGE_CHANGE_SOURCES = ["owner_ui", "agent_key", "person_door", "rollback"] as const;
export type PageChangeSource = (typeof PAGE_CHANGE_SOURCES)[number];

/**
 * The pace's hard limits (plan §4.2): a setting may be stricter, never looser.
 *  - think time: from the fresh read to the write, a structure's (a tag, a pin, an order) and a text's;
 *  - between two writes of the page, and between two edits of a published post (not in v1);
 *  - a read older than `rereadAfterMs` is read again before the write (the browser's memo holds one 5 minutes);
 *  - a write the browser refused as `memo_stale` goes back to the read at most `memoRetryMax` times, then holds;
 *  - a day's writes of one page never over `dailyCeiling`, an undo's reserve on top.
 */
export const PAGE_MANAGE_LIMITS = {
  thinkTimeStructureMs: { min: 8_000, max: 25_000 },
  thinkTimeTextMs: { min: 15_000, max: 60_000 },
  thinkTimeFloorMs: 8_000,
  betweenWritesMs: { min: 20_000, max: 60_000 },
  betweenWritesFloorMs: 20_000,
  rereadAfterMs: 240_000,
  memoRetryMax: 3,
  dailyCeiling: 30,
  rollbackReserve: 2,
  stepsPerChangeMax: 40,
  changesPerSetMax: 12,
  /** Writes only while the page's operator is about (plan §4.2): 09:00–22:00 by the page browser's clock. */
  workHours: { from: 9, to: 22, timeZone: "Europe/Berlin" },
  /** A step's write waits out the page's own publishing writes due this soon. */
  publishingQuietMs: 10 * 60_000,
} as const;

/** The hour of the day by the page browser's clock (`PAGE_MANAGE_LIMITS.workHours.timeZone`). */
export function pageManageHour(now: Date): number {
  const hour = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: PAGE_MANAGE_LIMITS.workHours.timeZone }).format(now);
  return Number(hour);
}

/** Whether a page's face may be written now (the work hours). */
export function pageManageInWorkHours(now: Date): boolean {
  const hour = pageManageHour(now);
  return hour >= PAGE_MANAGE_LIMITS.workHours.from && hour < PAGE_MANAGE_LIMITS.workHours.to;
}

/** The pause after the page's last write before a step's own (20–60 s, the same for one step on every look). */
export function pageManageGapMs(stepId: number): number {
  const band = PAGE_MANAGE_LIMITS.betweenWritesMs;
  return Math.max(PAGE_MANAGE_LIMITS.betweenWritesFloorMs, band.min + ((stepId * 7919) % (band.max - band.min + 1)));
}

/** The routes a step of each kind may send. */
export const PAGE_CHANGE_STEP_ROUTES: Readonly<Record<PageChangeKind, readonly string[]>> = {
  display_name: ["manage.display_name"],
  bio: ["manage.profile_bio"],
  tags: ["manage.tag_add", "manage.tag_delete"],
  automated_message: ["manage.automated_create", "manage.automated_edit"],
  tier: ["manage.tier_edit"],
  tier_order: ["manage.tier_order"],
  wall: ["manage.wall_save"],
  wall_order: ["manage.wall_order"],
  pins: ["manage.pin_add", "manage.pin_move", "manage.pin_remove"],
};

/** A write of text a fan reads (a name, a bio, a message): the longer think time. */
export function pageChangeIsText(route: string): boolean {
  return route === "manage.display_name" || route === "manage.profile_bio" || route === "manage.automated_create" || route === "manage.automated_edit" || route === "manage.tier_edit";
}

/** A think time inside the route's band, from a 0..1 draw (the caller's randomness). */
export function pageChangeThinkTimeMs(route: string, draw: number): number {
  const band = pageChangeIsText(route) ? PAGE_MANAGE_LIMITS.thinkTimeTextMs : PAGE_MANAGE_LIMITS.thinkTimeStructureMs;
  const clamped = Math.min(1, Math.max(0, draw));
  return Math.max(PAGE_MANAGE_LIMITS.thinkTimeFloorMs, Math.round(band.min + (band.max - band.min) * clamped));
}
