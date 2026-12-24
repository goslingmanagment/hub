import { hasLaterHandinShift, type Database } from "@agency_hub_core/db";
import { HANDOVER_MS, moscowDayOfMs, otherShiftsOf, type WbOwnShift, type WbReportCard, type WbReportDoc, type WbViewer } from "@agency_hub_core/shared";

import { SALE_RULE } from "./sale-rule.ts";
import { arrivingOf, homesOfShifts, ownShiftOf, phaseOf } from "./shift-report-board-view.ts";
import { reportCardOf } from "./shift-report-card.ts";
import {
  handoverText, pageCatalog, personAccess, readSubjectOf, reportDateOf, saysSomething, shiftPageLabels, type PageCatalog, type Subject,
} from "./shift-report-draft.ts";
import { isTake, TAKE_NOTICE_MS } from "./shift-report-phases.ts";
import { isGone, listItemFor, pressHashesOf, provisionalOf, readReportFacts, reportFor, type ReportFacts, type ReportReader } from "./shift-report-read.ts";

/**
 * A report as Workboard's row of it (workboard/kinds/report.ts): the same facts Hub's own read takes, read for every
 * reader at once, and each reader's view made of them by the same pure functions. What is not the report's own — the
 * person's other shifts, the moment — is put together by `reportAt` (packages/shared/src/wb/report.ts) where the rows are.
 */

export { pageCatalog };

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const JUST_CLOSED_MS = 3 * 3_600_000;
const JUST_CLOSED_STEP_MS = 15 * MINUTE_MS;

export interface ReportRow {
  /** The day the report is of. */
  day: string;
  facts: ReportFacts;
  /** The shift as the person's other boards name it; null — it is gone. */
  shift: WbOwnShift | null;
  /** Shares that wait for a next shift of theirs: told in the row of their newest shift alone. */
  arriving: { count: number; mills: number } | null;
}

/** The shift a key means; `joined` — that shift was merged into this one. Null — there is no report to read. */
export async function readReportSubject(db: Database, shiftId: number): Promise<{ subject: Subject; joined: boolean } | null> {
  const subject = await readSubjectOf(db, shiftId);
  return subject === null ? null : { subject, joined: subject.shift.id !== shiftId };
}

export async function readReportRow(db: Database, subject: Subject, catalog: PageCatalog, now: Date): Promise<ReportRow> {
  const { userIds } = subject;
  const facts = await readReportFacts(db, {
    subject, catalog, now,
    reads: { own: true, preview: true, decidesGone: true },
    // Gengar's line switched off is the claims' pass's to clear (`clearSaleClaimsArbiter`): the row knows no setting.
    arbiterMinutes: async () => 1,
    provisional: () => provisionalOf(db, subject, now),
  });
  const day = reportDateOf(subject.shift, facts.handin);
  if (isGone(subject)) return { day, facts, shift: null, arriving: null };
  const own = ownShiftOf(subject.shift, facts.handin);
  // As a board of another shift of theirs asks it: what is in one that waits for them, never in the one going.
  const waits = !own.ongoing && otherShiftsOf([own], 0).length > 0;
  const homes = await homesOfShifts(db, { shifts: subject.enabled && waits ? [own] : [], userIds, now });
  const newest = subject.enabled && !await hasLaterHandinShift(db, { userIds, shiftId: own.shiftId, startedAt: subject.shift.startedAt });
  return { day, facts, shift: { ...own, ...homes.get(own.shiftId) }, arriving: newest ? await arrivingOf(db, userIds) : null };
}

/** The facts as the row keeps them: the pages of this report alone, and no moment that only `reportDue` asks for. */
export function reportRowOf({ facts, ...row }: ReportRow): ReportRow {
  const { board, catalog } = facts;
  const lines = [...facts.draft ?? [], ...facts.versions.flatMap((version) => [...version.lines, ...version.pages]), ...(board?.candidates ?? []).flatMap((one) => one.lines), ...board?.signable ?? []];
  const labels = new Set([
    ...shiftPageLabels(facts.subject.shift), ...lines.map((line) => line.pageLabel), ...(board?.before ?? []).map((sale) => sale.pageLabel),
    ...facts.offPlatform.map((line) => line.pageLabel ?? null), ...(board?.sightings ?? []).map((one) => catalog.labelOf.get(one.pageId) ?? null),
  ]);
  // Its models' other pages too: the board names those the shift was not on.
  const models = new Set(shiftPageLabels(facts.subject.shift).flatMap((label) => catalog.info.get(label)?.modelSlug ?? []));
  for (const [label, info] of catalog.info) if (models.has(info.modelSlug)) labels.add(label);
  const kept = [...labels].filter((label): label is string => label !== null);
  const pageIds = kept.flatMap((label) => catalog.idOf.get(label) ?? []);
  return {
    ...row,
    facts: {
      ...facts,
      catalog: {
        idOf: new Map(kept.flatMap((label) => (catalog.idOf.has(label) ? [[label, catalog.idOf.get(label)!] as const] : []))),
        labelOf: new Map(pageIds.map((id) => [id, catalog.labelOf.get(id)!])),
        info: new Map(kept.flatMap((label) => (catalog.info.has(label) ? [[label, catalog.info.get(label)!] as const] : []))),
      },
      board: board === null ? null : { ...board, colleagues: board.colleagues.map((one) => ({ ...one, until: null })) },
    },
  };
}

/** The row as this reader has it. Pure. */
export function reportRowFor({ facts, shift, arriving }: ReportRow, viewer: Pick<WbViewer, "userId" | "role" | "ownLogins" | "pages" | "assignedPages" | "owner">): Exclude<WbReportDoc, { is: "joined" }> {
  const { subject, catalog } = facts;
  const person = { userIds: subject.userIds, enabledSince: subject.person?.submitsShiftSince?.toISOString() ?? null };
  const access = personAccess({ userId: viewer.userId, role: viewer.role, pageIds: viewer.assignedPages ?? [] }, subject, catalog);
  if (access === null) return { is: "closed", ...person, card: cardFor(facts, viewer, null) };
  const own = access.access === "own";
  const reader: ReportReader = {
    ...access, kind: "person", userIds: own ? subject.userIds : [...viewer.ownLogins], decides: viewer.role === "owner" || viewer.role === "team_lead", decidesGone: viewer.owner,
  };
  const { lines, ...still } = reportFor(facts, reader);
  const { view } = still.report;
  const draftTotalMills = view?.source === "draft" ? view.totalMills : null;
  const given = own || isGone(subject) || facts.handin === null || !saysSomething(facts.handin) ? []
    : shiftPageLabels(subject.shift).filter((label) => viewer.assignedPages?.has(catalog.idOf.get(label) ?? -1) === true);
  return {
    is: "report", ...person, ...still,
    item: listItemFor(facts, reader, draftTotalMills),
    card: cardFor(facts, viewer, draftTotalMills),
    ...(given.length === 0 ? {} : { handover: { pages: given, text: handoverText(facts.handin!, catalog, given) } }),
    own: !own ? null : { shift, arriving, ...pressHashesOf(facts, lines) },
  };
}

/** The shift in the lists of the team's reports: on a page of the reader's teams, whether they were given it or not. Pure. */
function cardFor(facts: ReportFacts, viewer: Pick<WbViewer, "userId" | "pages">, draftTotalMills: number | null): WbReportCard | null {
  const { subject: { shift, person, userIds }, catalog, names, board } = facts;
  const pages = viewer.pages === null ? null : new Set([...viewer.pages].flatMap((id) => catalog.labelOf.get(id) ?? []));
  if (isGone(facts.subject) || (pages !== null && !shiftPageLabels(shift).some((label) => pages.has(label)))) return null;
  const own = userIds.includes(viewer.userId);
  const candidate = board?.candidates.at(-1) ?? null;
  return reportCardOf({
    shift, person, userIds, catalog, candidate, handin: facts.handin, version: facts.versions.at(-1) ?? null,
    personName: person?.displayName ?? names.get(shift.userId) ?? `#${shift.userId}`,
    ownerChanges: (board?.proposals ?? []).filter((one) => one.candidateId === candidate?.id && one.kind === "owner_change").length,
    // A hand-in's sales are the board's while it is on the check.
    fans: new Map([...board?.fans ?? [], ...facts.fans]),
  }, { own, cutTo: own ? null : pages }, draftTotalMills);
}

/**
 * When the row changes by time alone, no table marked. A going shift — in a minute: its worked time, what it lacks, the
 * sales of its own hours. A closed one — at the first of the moments its facts turn at, and while the days its sales still
 * wait in are not over, with every Moscow midnight: its report's day ends, a sender who left is gone. Just closed, it is
 * looked at often: the work of others around it closes an hour after their last action. Null — nothing is ahead. Pure.
 */
export function reportDue({ subject: { shift }, handin, draft, board }: Pick<ReportFacts, "subject" | "handin" | "draft" | "board">, now: Date): Date | null {
  const at = now.getTime();
  if (shift.state === "going") return new Date(at + MINUTE_MS);
  const turns = [
    // A take's notice is open for a week, a dispute on Gengar's line until its moment.
    ...(board?.claims ?? []).flatMap((claim) => [
      ...(isTake(claim) ? [claim.silenceAt!.getTime() + TAKE_NOTICE_MS] : []),
      ...(claim.state === "owner" && claim.arbiterUntil !== null ? [claim.arbiterUntil.getTime()] : []),
    ]),
    // Said and counted to the last millisecond of theirs: another answer from the next one.
    ...(board?.previous ?? []).map((one) => one.endedAt.getTime() + HANDOVER_MS + 1),
    ...(board?.colleagues ?? []).flatMap((one) => (one.until === null ? [] : [one.until.getTime() + 1])),
    ...(draft ?? []).flatMap((line) => (line.rule.waitsUntil === undefined ? [] : [Date.parse(line.rule.waitsUntil)])),
  ];
  if (!isGone({ shift }) && phaseOf(handin) !== "counted") {
    const ended = shift.endedAt.getTime();
    if (at < ended + JUST_CLOSED_MS) turns.push(at + JUST_CLOSED_STEP_MS);
    if (at < ended + SALE_RULE.ppvWaitMs + DAY_MS) turns.push(Date.parse(`${moscowDayOfMs(at + DAY_MS)}T00:00:00+03:00`));
  }
  const next = Math.min(...turns.filter((turn) => turn > at));
  return Number.isFinite(next) ? new Date(next) : null;
}
