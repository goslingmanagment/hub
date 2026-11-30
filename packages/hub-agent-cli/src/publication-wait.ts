import { KernelApiError, type KernelClient, type KernelOperationResponse } from "@kernel/sdk";

import type { HubRunDeps } from "./commands.ts";

/**
 * `hub publication-wait` (owner 2026-12-01): waits until approved wall posts
 * are on the platform's own schedule, reading each with `agentPublicationGet`
 * and nothing else. Hub puts an approved post into the schedule at once, five
 * per page in a row and the next five 10 minutes later, so a batch of 12 is
 * there in minutes; an agent says «в отложке» only after this command does.
 *
 * Kept apart from commands.ts so its clock, pauses and verdicts are tested on
 * their own (tests/hub-agent-cli-publication-wait.test.ts); the command there
 * reads the flags and wraps the answer.
 *
 * WHAT IT ANSWERS, per post:
 * - scheduled: its approved revision, `scheduled` with the platform's post id,
 *   no withdrawal, its time more than 5 minutes ahead;
 * - dueNow: out or going out now (`published`, `processing`, or `scheduled`
 *   within 5 minutes: OnlyFans' «now» mode records a post sent now as scheduled);
 * - problem: `draft`, `rejected`, `missed`, `unknown`, `not_published`,
 *   `withdrawn`, `cancelled`, another revision approved since
 *   (`revision_changed`), `scheduled` without the platform's id
 *   (`missing_platform_ref`), a withdrawal sent (`withdrawing`), or no such
 *   publication of the key's pages (`not_found`);
 * - pending: `approved` or `submitting`: Hub has not finished with it yet.
 *
 * WHEN IT STOPS: nothing pending; every page with posts still pending is
 * stalled — none of its posts moved for `stallSeconds` while all wait in
 * `approved` (or for 35 minutes at least while one is `submitting`: a chain
 * in flight is work, not a stall), so one paused page does not stop the wait
 * for a live one; the overall limit; five rounds in a row where no read
 * answered (exit 4, the last known state still printed); or `--once`.
 */

export type PublicationDetail = KernelOperationResponse<"agentPublicationGet">;

export const PUBLICATION_WAIT_ITEMS_MAX = 200;
export const PUBLICATION_WAIT_POLL_SECONDS = { min: 15, max: 120, default: 30 } as const;
export const PUBLICATION_WAIT_STALL_SECONDS = { min: 300, max: 7200, default: 1200 } as const;
export const PUBLICATION_WAIT_MAX_WAIT_SECONDS_MAX = 14_400;
/** A page with a create in flight is stalled only after this long without a change. */
export const PUBLICATION_WAIT_SUBMITTING_STALL_SECONDS = 2100;
/** A post whose time is this close is out (or going out) now, not "in the schedule". */
export const PUBLICATION_WAIT_DUE_NOW_SECONDS = 300;
/** Reads at once. */
export const PUBLICATION_WAIT_PARALLEL = 4;
/** Rounds in a row where no read answered: Hub is unreachable. */
export const PUBLICATION_WAIT_FAILED_ROUNDS_MAX = 5;

const MS = 1000;
const REASON_MAX = 120;

const PROBLEM_STATUSES = new Set(["draft", "rejected", "missed", "unknown", "not_published", "withdrawn", "cancelled"]);

export interface PublicationWaitItem {
  id: number;
  /** The approved revision the caller saw; null — the one the first read finds. */
  rev: number | null;
}

export interface PublicationWaitOptions {
  items: readonly PublicationWaitItem[];
  once: boolean;
  pollSeconds: number;
  stallSeconds: number;
  /** null: from the busiest page after the first round. */
  maxWaitSeconds: number | null;
}

export type PublicationWaitOutcome = "scheduled" | "problems" | "pending" | "stalled" | "timed_out" | "hub_unreachable";

export type PublicationVerdict =
  | { kind: "scheduled" }
  | { kind: "due_now" }
  | { kind: "problem"; reason: string }
  | { kind: "pending" };

/** `--items 149,150:812 --items 151`: ids, each with its approved revision or without. */
export function parsePublicationWaitItems(raw: readonly string[]): { items: PublicationWaitItem[] } | { error: string } {
  const byId = new Map<number, number | null>();
  for (const token of raw.flatMap((value) => value.split(",")).map((value) => value.trim()).filter((value) => value !== "")) {
    const match = /^(\d+)(?::(\d+))?$/.exec(token);
    const id = match === null ? Number.NaN : Number(match[1]);
    const rev = match?.[2] === undefined ? null : Number(match[2]);
    if (!Number.isSafeInteger(id) || id <= 0 || (rev !== null && (!Number.isSafeInteger(rev) || rev <= 0))) {
      return { error: `--items takes id or id:revision (positive integers), got "${token}"` };
    }
    const seen = byId.get(id);
    if (seen !== undefined && seen !== null && rev !== null && seen !== rev) {
      return { error: `--items names publication ${id} with two revisions (${seen} and ${rev})` };
    }
    byId.set(id, seen ?? rev);
  }
  if (byId.size === 0) return { error: "--items is required: the approved publications' ids (id or id:revision, comma-separated)" };
  if (byId.size > PUBLICATION_WAIT_ITEMS_MAX) return { error: `--items takes at most ${PUBLICATION_WAIT_ITEMS_MAX} publications, got ${byId.size}` };
  return { items: [...byId].map(([id, rev]) => ({ id, rev })) };
}

/** The overall limit when none is given: the busiest page's `k` posts, five in a row and ten minutes between fives, plus half an hour; one to four hours. */
export function publicationWaitAutoMaxSeconds(busiestPage: number): number {
  const k = Math.max(busiestPage, 0);
  const minutes = k + 10 * Math.floor((Math.max(k, 1) - 1) / 5) + 30;
  return Math.min(PUBLICATION_WAIT_MAX_WAIT_SECONDS_MAX, Math.max(3600, minutes * 60));
}

/** Where one post stands, read at `nowMs`, against the revision the wait holds (null: any). */
export function publicationVerdict(publication: PublicationDetail, pinnedRev: number | null, nowMs: number): PublicationVerdict {
  if (PROBLEM_STATUSES.has(publication.status)) return { kind: "problem", reason: publication.status };
  if (pinnedRev !== null && (publication.revision?.id ?? null) !== pinnedRev) return { kind: "problem", reason: "revision_changed" };
  switch (publication.status) {
    case "approved":
    case "submitting":
      return { kind: "pending" };
    case "published":
    case "processing":
      return { kind: "due_now" };
    case "scheduled":
      if (publication.platformPostRef === null) return { kind: "problem", reason: "missing_platform_ref" };
      if (publication.withdrawal !== null) return { kind: "problem", reason: "withdrawing" };
      return Date.parse(publication.publishAt) > nowMs + PUBLICATION_WAIT_DUE_NOW_SECONDS * MS ? { kind: "scheduled" } : { kind: "due_now" };
    default:
      return { kind: "problem", reason: publication.status };
  }
}

interface Tracked {
  id: number;
  /** undefined until the first read answers. */
  pinnedRev: number | null | undefined;
  last: PublicationDetail | null;
  verdict: PublicationVerdict | null;
  notFound: boolean;
}

type ReadAnswer =
  | { ok: true; publication: PublicationDetail }
  | { ok: false; notFound: true }
  | { ok: false; notFound: false; retryAfterMs: number | null };

/** One read; a refusal of the key (401/403) or an answer outside the contract ends the wait (exit 4). */
async function readOne(client: KernelClient, id: number): Promise<ReadAnswer> {
  try {
    return { ok: true, publication: await client.agentPublicationGet({ params: { id } }) };
  } catch (error) {
    if (!(error instanceof KernelApiError)) throw error;
    if (error.status === 404) return { ok: false, notFound: true };
    if (error.category === "network" || error.category === "server" || error.category === "rate_limit") {
      // The SDK keeps the body, not the headers: a 429's `retryAfterMs` is how Hub says Retry-After there.
      const after = (error.body as { retryAfterMs?: unknown } | null)?.retryAfterMs;
      return { ok: false, notFound: false, retryAfterMs: typeof after === "number" && after > 0 ? after : null };
    }
    throw error;
  }
}

async function eachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await run(item as T);
    }
  }));
}

/** What moved on a page: any of these of any post there. */
function progressMark(publication: PublicationDetail): string {
  return [publication.status, publication.updatedAt, publication.events.length, publication.albumRun?.done ?? ""].join("|");
}

export interface PublicationWaitAnswer {
  data: Record<string, unknown>;
  failed: number;
  meta: Record<string, unknown>;
}

export async function runPublicationWait(client: KernelClient, options: PublicationWaitOptions, deps: Pick<HubRunDeps, "now" | "sleep" | "progress">): Promise<PublicationWaitAnswer> {
  const started = deps.now();
  const tracked = options.items.map((item): Tracked => ({ id: item.id, pinnedRev: item.rev ?? undefined, last: null, verdict: null, notFound: false }));
  const marks = new Map<number, string>();
  const pageProgressAt = new Map<string, number>();
  let calls = 0;
  let rounds = 0;
  let transientFailures = 0;
  let failedRoundsInRow = 0;
  let maxWaitSeconds = options.maxWaitSeconds;

  const pending = () => tracked.filter((item) => item.verdict === null || item.verdict.kind === "pending");
  const pageOf = (item: Tracked) => item.last?.pageLabel ?? null;

  /** One round over `items`; true when at least one read answered. */
  const round = async (items: readonly Tracked[]): Promise<{ answered: boolean; retryAfterMs: number | null }> => {
    rounds += 1;
    let answered = false;
    let retryAfterMs: number | null = null;
    await eachLimited(items, PUBLICATION_WAIT_PARALLEL, async (item) => {
      calls += 1;
      const answer = await readOne(client, item.id);
      const now = deps.now();
      if (!answer.ok && !answer.notFound) {
        transientFailures += 1;
        if (answer.retryAfterMs !== null) retryAfterMs = Math.max(retryAfterMs ?? 0, answer.retryAfterMs);
        return;
      }
      answered = true;
      const before = item.verdict;
      if (!answer.ok) {
        item.notFound = true;
        item.verdict = { kind: "problem", reason: "not_found" };
      } else {
        const publication = answer.publication;
        if (item.pinnedRev === undefined) item.pinnedRev = publication.revision?.id ?? null;
        const mark = progressMark(publication);
        const page = publication.pageLabel;
        if (!pageProgressAt.has(page) || (marks.has(item.id) && marks.get(item.id) !== mark)) pageProgressAt.set(page, now);
        marks.set(item.id, mark);
        const status = item.last?.status ?? null;
        item.last = publication;
        item.verdict = publicationVerdict(publication, item.pinnedRev, now);
        if (status !== publication.status) deps.progress(`#${item.id} ${page}: ${status ?? "—"} → ${publication.status}`);
      }
      if (before?.kind !== item.verdict.kind && item.verdict.kind === "problem") deps.progress(`#${item.id}: problem ${item.verdict.reason}`);
    });
    failedRoundsInRow = answered ? 0 : failedRoundsInRow + 1;
    return { answered, retryAfterMs };
  };

  /** Pages with posts still pending, each stalled or not. */
  const pagesNow = (now: number): Map<string | null, boolean> => {
    const pages = new Map<string | null, boolean>();
    for (const item of pending()) {
      const page = pageOf(item);
      if (page === null || item.verdict === null) {
        pages.set(page, false);
        continue;
      }
      const quietMs = now - (pageProgressAt.get(page) ?? now);
      const stalled = item.last?.status === "submitting"
        ? quietMs >= Math.max(options.stallSeconds, PUBLICATION_WAIT_SUBMITTING_STALL_SECONDS) * MS
        : quietMs >= options.stallSeconds * MS;
      pages.set(page, (pages.get(page) ?? true) && stalled);
    }
    return pages;
  };

  let stop: PublicationWaitOutcome | null = null;
  let last = await round(tracked);
  if (maxWaitSeconds === null) {
    const perPage = new Map<string, number>();
    for (const item of pending()) {
      const page = pageOf(item);
      if (page !== null) perPage.set(page, (perPage.get(page) ?? 0) + 1);
    }
    maxWaitSeconds = publicationWaitAutoMaxSeconds(Math.max(0, ...perPage.values()));
  }
  while (pending().length > 0) {
    if (failedRoundsInRow >= PUBLICATION_WAIT_FAILED_ROUNDS_MAX) {
      stop = "hub_unreachable";
      break;
    }
    if (options.once) {
      // One round: no read answering is Hub unreachable, not «still pending».
      stop = failedRoundsInRow > 0 ? "hub_unreachable" : "pending";
      break;
    }
    const now = deps.now();
    const pages = pagesNow(now);
    if (pages.size > 0 && [...pages.values()].every(Boolean)) {
      stop = "stalled";
      break;
    }
    const pauseMs = Math.max(options.pollSeconds * MS, last.retryAfterMs ?? 0);
    if (now - started + pauseMs > maxWaitSeconds * MS) {
      stop = "timed_out";
      break;
    }
    await deps.sleep(pauseMs);
    last = await round(pending());
  }

  // Before «all scheduled»: read every confirmed post once more — one may have been taken off meanwhile.
  if (stop === null && rounds > 1 && !options.once && tracked.every((item) => item.verdict?.kind === "scheduled" || item.verdict?.kind === "due_now")) {
    await round(tracked);
  }

  const now = deps.now();
  const ids = (kind: PublicationVerdict["kind"]) => tracked.filter((item) => item.verdict?.kind === kind).map((item) => item.id);
  const problems = tracked.flatMap((item) => (item.verdict?.kind === "problem" ? [{
    id: item.id,
    page: pageOf(item),
    publishAt: item.last?.publishAt ?? null,
    status: item.notFound ? null : item.last?.status ?? null,
    reason: item.verdict.reason,
    ...(item.last?.statusReason ? { why: item.last.statusReason.slice(0, REASON_MAX) } : {}),
  }] : []));
  const waiting = pending().map((item) => {
    const page = pageOf(item);
    return {
      id: item.id,
      page,
      publishAt: item.last?.publishAt ?? null,
      status: item.last?.status ?? null,
      quietSeconds: page === null ? null : Math.trunc((now - (pageProgressAt.get(page) ?? now)) / MS),
    };
  });
  const outcome: PublicationWaitOutcome = stop ?? (waiting.length > 0 ? "pending" : problems.length > 0 ? "problems" : "scheduled");
  const scheduled = ids("scheduled");
  const dueNow = ids("due_now");
  const blockers = [
    ...problems.map((problem) => `publication:${problem.id}:${problem.reason}`),
    ...waiting.map((item) => `publication:${item.id}:${item.status ?? "unread"}`),
  ];
  const waitedSeconds = Math.trunc((now - started) / MS);
  return {
    data: {
      outcome,
      counts: { asked: tracked.length, scheduled: scheduled.length, dueNow: dueNow.length, problems: problems.length, pending: waiting.length },
      scheduled,
      dueNow,
      problems,
      pending: waiting,
      conclusion: { blockers },
    },
    failed: outcome === "hub_unreachable" ? 1 : 0,
    meta: { calls, rounds, waitedSeconds, maxWaitSeconds, transientFailures },
  };
}
