import {
  SHIFT_REPORT_PHASE_CHIPS,
  personNameForms,
  saleSiteWords,
  type ShiftReportBoard,
  type ShiftReportGame,
  type ShiftReportOwner,
  type ShiftReportPhase,
  type ShiftReportRow,
} from "@agency_hub_core/contracts";
import { deciderOf, personsOfLogins } from "./teams.ts";
import {
  findHandinPersonOfUser,
  hasHandinEventSince,
  listPreviousShiftComments,
  listHandinMarks,
  listOffPlatform,
  listCurrentWordsOfSales,
  listHandinCandidates,
  listHandinPeopleOfUsers,
  listNotesOfSales,
  colleaguesOf,
  listPageColleagues,
  loadTeamFacts,
  listHandinNames,
  listHandinProposals,
  listHandinSaleFans,
  listHandinSalesOnPages,
  listHandinShifts,
  listHandinsOfShifts,
  listOpenSaleSightings,
  listSaleClaims,
  listSaleDeliveries,
  listHandinSalesByIds,
  listActiveSaleDecisions,
  listUserRoles,
  listTransactionPlatformRefs,
  type CandidateRow,
  type Database,
  type TeamFacts,
  type HandinRow,
  type HandinShift,
  type HandinVersionLine,
  type HandinPerson,
  type HandinSaleFan,
  type HandinSaleRow,
  type HandinVersionOffPlatform,
  type HandinVersionRow,
  type ProposalRow,
  type SaleDecisionRow,
  type SaleClaimRow,
  type SaleDeliveryRow,
  type SaleSightingRow,
  sumSaleHomesOfShifts,
} from "@agency_hub_core/db";
import { mapFanslyTransactionType } from "@agency_hub_core/fansly";
import {
  moscowDayOfMs, openShiftOf, otherShiftsOf, OWN_BEFORE_WORDS, OWN_SHIFTS_DAYS, ownShiftsAt, type WbOwnShift, type WbReportStill,
} from "@agency_hub_core/shared";

import { loadSaleReversalStatuses } from "./reversal-deductions-read.ts";
import { reportSums } from "./sale-claim-rules.ts";
import { openTakeNotices } from "./sale-claims.ts";
import { draftFacts, draftLines, heldSalesOf, modelsOfPages, offPlatformOfRows, ruleWordsOfLine, shiftPageLabels, type PageCatalog, type Subject } from "./shift-report-draft.ts";
import { SALE_RULE, isTeamHiddenSaleHome, splitShares } from "./sale-rule.ts";
import { arbiterHolds, closedByRule, moscowClock } from "./sale-arbiter.ts";
import { currentSharesOf, isOwnersWord, moveWordsOf } from "./sale-moves.ts";
import { commentText, dayWords, HANDOVER_MS, modelComment, shiftWords } from "./shift-handin-rules.ts";
import {
  SHIFT_REPORT_SIGNATURE_DECLINED_EVENT, appliesToLine, cardSuperseded, checkEndsAt, gengarState, holdsSale, isTake, mayAct, signedLines, withSettlementsNow, type BoardActor,
} from "./shift-report-phases.ts";

/**
 * The «Отчёт» board as a reader sees it (products plan 2026-11-13, package R; the contract shift-report-board.ts): a
 * column per page of the shift, rows as the sites' lists, newest first, the phase, the check, the questions, Gengar's
 * cards, the totals. Read, never written: the operations are shift-report-board.ts. The sums are `pageSums`, the one
 * place every number of a report is made.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const moscowDayStart = (at: number) => Date.parse(`${new Date(at + 3 * HOUR_MS).toISOString().slice(0, 10)}T00:00:00+03:00`);

/**
 * Who decides a dispute of a page's model, and how the texts name them: `deciderOf` (services/teams.ts) — the lead of
 * the model's team («Спор решит Марта»), the owner when it has none or the lead is a side of the shift («Спор решит
 * владелец»). Without the facts (a check with no model): the owner.
 */
export function disputeDecider(input: {
  modelSlug: string | null;
  facts?: TeamFacts;
  /** The people of the shift: a lead who is one of them does not decide its disputes. */
  sidePersonIds?: readonly number[];
}): ShiftReportBoard["decider"] {
  if (input.facts !== undefined && input.modelSlug !== null) {
    const model = input.facts.models.find((one) => one.slug === input.modelSlug);
    const decider = deciderOf(input.facts, model?.modelId ?? null, "dispute", input.sidePersonIds ?? []);
    if (decider.kind === "team_lead") {
      return { kind: "team_lead", user: { userId: decider.userId, name: decider.name, forms: personNameForms(decider.name) }, words: decider.name };
    }
  }
  return { kind: "owner", user: null, words: "владелец" };
}

/** The phase a report is in: a report handed in before the board (a version, no phase) is counted. */
export function phaseOf(handin: Pick<HandinRow, "phase" | "state"> | null): ShiftReportPhase {
  if (handin === null) return "draft";
  if (handin.phase === "draft" && handin.state === "submitted") return "counted";
  return handin.phase;
}

/** A shift as the person's other boards name it; `homes` — what the rule gives them in it, when it is to be told. */
export function ownShiftOf(shift: HandinShift, handin: HandinRow | null, homes: { count: number; mills: number } = { count: 0, mills: 0 }): WbOwnShift {
  return {
    shiftId: shift.id, startedAt: shift.startedAt.toISOString(), endedAt: shift.endedAt.toISOString(), words: shiftWords(shift.startedAt, shift.endedAt),
    ongoing: shift.state === "going", phase: phaseOf(handin), count: homes.count, mills: homes.mills,
  };
}

/** The person's own shifts (`ownShiftsAt`), with their reports. */
export async function ownShiftsOf(db: Database, input: { userIds: readonly number[]; since: Date; now: Date }): Promise<{ shifts: WbOwnShift[]; handins: Map<number, HandinRow> }> {
  const from = new Date(Math.max(input.since.getTime(), input.now.getTime() - OWN_SHIFTS_DAYS * DAY_MS));
  const rows = await listHandinShifts(db, { userIds: input.userIds, from, to: new Date(input.now.getTime() + 60_000) });
  const handins = await listHandinsOfShifts(db, rows.map((shift) => shift.id));
  return { shifts: ownShiftsAt(rows.map((shift) => ownShiftOf(shift, handins.get(shift.id) ?? null)), input.since, input.now), handins };
}

/** What the rule gives the person in each of these shifts. */
export async function homesOfShifts(db: Database, input: { shifts: ReadonlyArray<Pick<WbOwnShift, "shiftId" | "startedAt">>; userIds: readonly number[]; now: Date }) {
  if (input.shifts.length === 0) return new Map<number, { count: number; mills: number }>();
  return sumSaleHomesOfShifts(db, {
    shiftIds: input.shifts.map((shift) => shift.shiftId),
    userIds: input.userIds,
    // A PPV bought before a shift waits for it (SALE_RULE.ppvWaitMs): its home names that shift.
    from: new Date(Math.min(...input.shifts.map((shift) => Date.parse(shift.startedAt))) - SALE_RULE.ppvWaitMs - DAY_MS),
    to: new Date(input.now.getTime() + 60_000),
  });
}

/**
 * The person's own shifts for a board of theirs (`reportAt`): the others that wait for them head the board — a sale of an
 * earlier shift not handed in counts only in that shift's report, so this board points there, with what is in it — and
 * the shares that wait for their next shift, when no shift of theirs is open for them.
 */
export async function ownShiftsForBoard(
  db: Database, input: { userIds: readonly number[]; since: Date | null; shiftId: number; now: Date },
): Promise<{ shifts: WbOwnShift[]; arriving: { count: number; mills: number } | null }> {
  const { userIds, since, now } = input;
  const shifts = since === null ? [] : (await ownShiftsOf(db, { userIds, since, now })).shifts;
  const homes = await homesOfShifts(db, { shifts: otherShiftsOf(shifts, input.shiftId).filter((shift) => !shift.ongoing), userIds, now });
  return {
    shifts: shifts.map((shift) => ({ ...shift, ...homes.get(shift.shiftId) })),
    arriving: openShiftOf(shifts) === null ? await arrivingOf(db, userIds) : null,
  };
}

/** The board's switch for a shift: the person's right, granted before the shift began (a shift begun before is handed in the old way). */
export function boardOn(subject: Pick<Subject, "person" | "shift">): boolean {
  const since = subject.person?.submitsShiftSince ?? null;
  return since !== null && since.getTime() <= subject.shift.startedAt.getTime();
}

/** The site's words of a row (contracts `saleSiteWords`, the one dictionary): rows carry the rule's kinds (`ppv`, `post`…). */
export function siteWordsOf(platform: "fansly" | "onlyfans", kind: string): string {
  return saleSiteWords(platform, kind);
}

const platformOf = (value: string | undefined): "fansly" | "onlyfans" => (value === "onlyfans" ? "onlyfans" : "fansly");

interface People {
  nameOf(userId: number): string;
  person(userId: number): { userId: number; name: string; forms: ReturnType<typeof personNameForms> };
}

function owner(kind: ShiftReportOwner["kind"], userId: number | null, people: People, me: number): ShiftReportOwner {
  const name = userId === null ? null : people.nameOf(userId);
  const forms = name === null ? null : personNameForms(name);
  switch (kind) {
    case "me": return { kind, userId: me, name: people.nameOf(me), words: "моя" };
    case "share": return { kind, userId, name, words: forms ? `пополам с ${forms.ins}` : "пополам" };
    case "user": return { kind, userId, name, words: forms?.gen ?? "коллеги" };
    case "pot": return { kind, userId: null, name: null, words: "общак" };
    // A waiting PPV is its sender's (it goes to their next shift): the board says «чужая», the menu names the sender.
    case "waiting": return { kind, userId, name, words: forms?.gen ?? "коллеги" };
    case "decide": return { kind, userId: null, name: null, words: "решит владелец" };
    default: return { kind: "nobody", userId: null, name: null, words: "ничья" };
  }
}

/** Whose the rule says the line is. */
function ruleOwner(line: HandinVersionLine, people: People, me: number): ShiftReportOwner {
  if (line.rule.shareMills > 0) {
    return line.rule.shareMills < line.netMills && line.rule.toUserId !== null ? owner("share", line.rule.toUserId, people, me) : owner("me", null, people, me);
  }
  if (line.rule.home === "pot") return owner("pot", null, people, me);
  if (line.rule.home === "waiting") return owner("waiting", line.rule.toUserId ?? line.rule.senderUserId, people, me);
  if (line.rule.home === "decide") return owner("decide", null, people, me);
  if (line.rule.toUserId !== null) return owner("user", line.rule.toUserId, people, me);
  return owner("nobody", null, people, me);
}

/** Whose the line is now: the person's word over the rule, an agreement or a decision as what it counts. */
function lineOwner(line: HandinVersionLine, people: People, me: number): ShiftReportOwner {
  switch (line.statement) {
    case "give": return owner("user", line.toUserId ?? null, people, me);
    case "pot": return owner("pot", null, people, me);
    case "not_mine": return owner("nobody", null, people, me);
    case "share": return owner("share", line.shareWithUserId, people, me);
    case "mine": return owner("me", null, people, me);
    default:
      if (line.settled !== undefined && line.amountMills > 0) return owner("me", null, people, me);
      return ruleOwner(line, people, me);
  }
}

const sameOwner = (a: ShiftReportOwner, b: ShiftReportOwner) => a.kind === b.kind && (a.userId ?? 0) === (b.userId ?? 0);

/**
 * A nobody's sale the report only lies near (H8, review 2026-12): «Рядом» at $0 with nothing said on it. The person's own
 * board shows it (theirs to take by «моё»); a reader cut to their pages — a colleague, a team lead, their preview of the
 * draft too — never sees it, as no screen of theirs shows a nobody's sale (`isTeamHiddenSaleHome`). The owner reads the
 * whole report.
 */
export const nobodysNearLine = (line: Pick<HandinVersionLine, "rule" | "amountMills" | "statement">) =>
  isTeamHiddenSaleHome(line.rule.home) && line.amountMills === 0 && line.statement === null;

/** The report the board is of, whoever reads it. */
export interface BoardReport {
  subject: Subject;
  catalog: PageCatalog;
  handin: HandinRow | null;
  versions: readonly HandinVersionRow[];
  /** «Мимо площадки», as the report has it now. */
  offPlatform: readonly HandinVersionOffPlatform[];
}

/** One reader of the board. */
export interface BoardReader {
  actor: BoardActor;
  /** A reader cut to their pages; null — the whole board. */
  cutTo: Set<string> | null;
  /** The owner and a team lead see the draft before a version exists. */
  draftPreview: boolean;
  /** The draft now (own, or a preview); null — not read for this reader. */
  draft: readonly HandinVersionLine[] | null;
  /** The report's posts, one per model (own, counted), and each model's copy (0427). */
  posts: ReadonlyArray<{ modelSlug: string; modelName: string }>;
  postCopies: ReadonlyArray<{ modelSlug: string; version: number; copiedAt: Date }>;
}

/** What the board is made of beside the report itself: read once, of every page of it, for any reader (`boardOf` cuts it). */
export interface BoardFacts {
  candidates: CandidateRow[];
  proposals: ProposalRow[];
  /** What «Подтверждаю» would sign now; null — it signs nothing now. */
  signable: HandinVersionLine[] | null;
  /** The sales of the shift's pages and day before it began. */
  before: Awaited<ReturnType<typeof listHandinSalesOnPages>>;
  sightings: SaleSightingRow[];
  /** The deliveries of the shares the report once counted: to the person, by a decision since. */
  moving: SaleDeliveryRow[];
  /** Every claim of the board's sales, the newest first. */
  claims: SaleClaimRow[];
  /** The takes of the person's sales whose notice is open. */
  notices: Set<number>;
  fans: Map<number, HandinSaleFan>;
  refs: Awaited<ReturnType<typeof listTransactionPlatformRefs>>;
  colleagues: Awaited<ReturnType<typeof listPageColleagues>>;
  names: Map<number, string>;
  /** Who hands shifts in by the board, of the people named; everyone a share may be of, with their logins. */
  people: Map<number, HandinPerson>;
  shareNames: Map<number, string>;
  /** The newest words on the sales given away. */
  words: Awaited<ReturnType<typeof listCurrentWordsOfSales>>;
  beforeNotes: Map<number, { note: string; userId: number }>;
  reversals: Awaited<ReturnType<typeof loadSaleReversalStatuses>>;
  /** Who decides the disputes of each page. */
  deciders: Map<string, ShiftReportBoard["decider"]>;
  decisions: Map<number, SaleDecisionRow>;
  authorRoles: Map<number, string>;
  authorNames: Map<number, string>;
  /** The sales the person may play with, as they stand now. */
  sales: Map<number, HandinSaleRow>;
  /** The deliveries of the decisions on the rows' sales. */
  deliveries: SaleDeliveryRow[];
  /** The decisions that are the owner's word. */
  ownersWord: Set<number>;
  /** The sales whose dispute is on Gengar's line. */
  onArbiter: Set<number>;
  /** A signature at the hand-in was not applied. */
  signatureDeclined: boolean;
  previous: Awaited<ReturnType<typeof listPreviousShiftComments>>;
  previousNames: Map<number, string>;
}

const isGoneShift = (subject: Pick<Subject, "shift">) => subject.shift.state === "dropped" || subject.shift.state === "merged";

/**
 * What the board stands on for this report. A gone shift's report (dropped, or merged into one with its own report) is
 * read as it stands, its stored version alone: «Учтён», no candidate, no press is anyone's. It is the owner's to decide,
 * the board on or not. Without the board (the right off, or granted after the shift began) the person still sees their
 * own shift as the old screen showed it (`preview`): read only, by the rule, the old notice.
 */
function standingOf({ subject, handin }: Pick<BoardReport, "subject" | "handin">): { gone: boolean; preview: boolean; phase: ShiftReportPhase } {
  const gone = isGoneShift(subject);
  const preview = !gone && !boardOn(subject);
  return { gone, preview, phase: preview ? "draft" : gone ? "counted" : phaseOf(handin) };
}

/**
 * `own` — for the person's own reading, `preview` — for one who sees the draft before a version exists: what only they
 * see is read for them alone. `arbiterMinutes` — the live `saleArbiterMinutes`: a dispute is on Gengar's line only while
 * it is above 0 (PR-H3). Null — nobody else has a board of such a shift.
 */
export async function readBoardFacts(
  db: Database,
  report: BoardReport,
  input: { own: boolean; preview: boolean; draft: readonly HandinVersionLine[] | null; arbiterMinutes: number; now: Date },
): Promise<BoardFacts | null> {
  const { subject, catalog, handin } = report;
  const { own, now } = input;
  const { gone, preview, phase } = standingOf(report);
  if (preview && !own) return null;
  const latest = report.versions.at(-1) ?? null;
  const candidates = handin === null || gone ? [] : await listHandinCandidates(db, handin.id);
  const candidate = candidates.at(-1) ?? null;
  const proposals = handin === null || gone ? [] : await listHandinProposals(db, handin.id);
  const signable = (own || input.preview) && phase === "confirm" && candidate !== null && handin !== null
    ? (await signableOf(db, { subject, catalog, handin, candidate })).lines : null;

  // Every line a reader's board may stand on, and every page it may have.
  const lines = [...(latest?.lines ?? []), ...(phase === "checking" ? candidate?.lines ?? [] : []), ...(signable ?? []), ...(input.draft ?? [])]
    .filter((line) => line.transactionId !== null);
  const shiftLabels = shiftPageLabels(subject.shift);
  const labels = [...new Set([...shiftLabels, ...lines.flatMap((line) => line.pageLabel ?? []), ...(gone ? latest?.pages ?? [] : []).map((page) => page.pageLabel)])];
  const pageIds = labels.map((label) => catalog.idOf.get(label)).filter((id): id is number => id !== undefined);
  const lineIds = [...new Set(lines.map((line) => line.transactionId!))];

  // Sales of the same pages and day before the shift began: folded into one row a page.
  // A gone shift's board is its stored version alone: no live read of the sales before it, no «нет в Hub» row on it.
  const start = subject.shift.startedAt.getTime();
  const before = gone ? [] : await listHandinSalesOnPages(db, { pageIds, from: new Date(moscowDayStart(start)), to: subject.shift.startedAt, limit: 500, hideNobody: true });
  // «Нет в Hub»: what the site showed and Hub does not hold, in the shift's window.
  const windowEnd = subject.shift.state === "going" ? now : new Date(subject.shift.endedAt.getTime() + 1);
  const sightings = gone ? [] : (await listOpenSaleSightings(db, { pageIds, from: subject.shift.startedAt, to: windowEnd }))
    .filter((one) => one.addedHandinId === null || one.addedHandinId === handin?.id);

  // The counted version may contain no trace of a sale once a decision moves its share.
  const countedIds = !own || preview || gone || phase !== "counted" ? []
    : [...new Set([...candidates, ...report.versions].flatMap((version) => version.lines.flatMap((line) => (line.transactionId !== null && line.amountMills > 0 ? [line.transactionId] : []))))];
  const moving = countedIds.length === 0 ? [] : await listSaleDeliveries(db, { userIds: subject.userIds, transactionIds: countedIds });

  const ids = [...new Set([...lineIds, ...before.map((sale) => sale.transactionId)])];
  const claims = ids.length === 0 ? [] : await listSaleClaims(db, { transactionIds: ids, limit: null });
  const notices = new Set((await openTakeNotices(db, claims.filter((claim) => isIncoming(claim, report)), now)).map((claim) => claim.id));
  const fans = await listHandinSaleFans(db, [...ids, ...moving.flatMap((row) => row.decision.transactionId ?? [])]);
  const refs = await listTransactionPlatformRefs(db, ids);
  const colleagues = own ? await listPageColleagues(db, { pageIds, exceptUserIds: subject.userIds, now }) : [];
  const decisions = await listActiveSaleDecisions(db, ids);
  const authors = [...new Set([...decisions.values()].flatMap((one) => (one.decidedByUserId === null ? [] : [one.decidedByUserId])))];

  // The sale game (PR-H2): every row's words read its open questions, its decisions' deliveries and their people (a
  // lead's or the owner's look at a board, «Подтвердите» too); the presses (`game`) are for the person's own in play.
  const sales = new Map((own && isPlayed(report) ? await listHandinSalesByIds(db, lineIds) : []).map((sale) => [sale.transactionId, sale]));
  const ofLines = [...decisions.values()].filter((one) => one.transactionId !== null && lineIds.includes(one.transactionId));
  const deliveries = ofLines.length === 0 ? [] : await listSaleDeliveries(db, { decisionIds: ofLines.map((one) => one.id) });
  // The owner's word as the doors read it (`isOwnersWord`: line 3, or one from before the lines, his own Telegram message
  // too): a door the board offers is one the server takes.
  const ownersWord = new Set<number>();
  for (const one of ofLines) if (await isOwnersWord(db, one)) ownersWord.add(one.id);
  const onArbiter = new Set(lineIds.filter((id) => arbiterHolds(claims.filter((claim) => claim.transactionId === id && isOpenClaim(claim)), input.arbiterMinutes, now)));
  // Everyone a row's words may name: the shares, a move's author and the one it came to (never a bare «#id»).
  const shareUsers = [
    ...[...sales.values()].flatMap((sale) => currentSharesOf(sale, decisions.get(sale.transactionId))?.map((share) => share.userId) ?? []),
    ...ofLines.flatMap((decision) => [...decision.shares.map((share) => share.userId), decision.movedByUserId, moveWordsOf(decision)?.toUserId ?? null]),
  ].filter((id): id is number => id !== null);
  const userIds = [...new Set([
    subject.shift.userId, ...colleagues.map((one) => one.userId),
    ...lines.flatMap((line) => [line.rule.toUserId, line.rule.senderUserId, line.shareWithUserId, line.toUserId ?? null]),
    ...claims.flatMap((claim) => [claim.claimantUserId, claim.sideUserId]),
    ...proposals.flatMap((proposal) => [proposal.fromUserId, proposal.toUserId]),
    ...before.flatMap((sale) => sale.home?.shares.map((share) => share.userId) ?? []),
  ].filter((id): id is number => id !== null))];

  const teams = await loadTeamFacts(db);
  const sidePersonIds = personsOfLogins(teams, [subject.shift.userId]);
  const previous = await listPreviousShiftComments(db, { shiftId: subject.shift.id, pageLabels: shiftLabels, before: subject.shift.startedAt, since: new Date(now.getTime() - HANDOVER_MS), limit: 10 });
  return {
    candidates, proposals, signable, before, sightings, moving, claims, notices, fans, refs, colleagues, decisions, sales, deliveries, ownersWord, onArbiter, previous,
    names: await listHandinNames(db, userIds),
    people: await listHandinPeopleOfUsers(db, [...new Set([...userIds, ...shareUsers])]),
    shareNames: await listHandinNames(db, shareUsers),
    words: await listCurrentWordsOfSales(db, lines.flatMap((line) => (line.statement === "give" ? [line.transactionId!] : []))),
    beforeNotes: await listNotesOfSales(db, before.map((sale) => sale.transactionId)),
    // The board's badge is its subject's deduction, whoever reads it (never the sum of every target).
    reversals: await loadSaleReversalStatuses(db, { transactionIds: ids, viewerPersonId: subject.person?.personId ?? null }),
    deciders: new Map(labels.map((label) => [label, disputeDecider({ modelSlug: catalog.info.get(label)?.modelSlug ?? null, facts: teams, sidePersonIds })])),
    authorRoles: await listUserRoles(db, authors),
    authorNames: await listHandinNames(db, authors),
    signatureDeclined: own && phase === "confirm" && candidate !== null && handin !== null && candidate.signed === null
      && await hasHandinEventSince(db, { handinId: handin.id, event: SHIFT_REPORT_SIGNATURE_DECLINED_EVENT, since: candidate.cutoffAt }),
    previousNames: await listHandinNames(db, previous.map((one) => one.userId)),
  };
}

/** A colleague's word on a sale of the person: not of this report itself, nor a dispute of the board (the row says it itself). */
const isIncoming = (claim: SaleClaimRow, { subject, handin }: Pick<BoardReport, "subject" | "handin">) => claim.kind === "claim" && claim.sideUserId !== null
  && subject.userIds.includes(claim.sideUserId) && claim.claimantHandinId !== handin?.id && claim.state !== "withdrawn" && claim.origin !== "move";
/** Every open question of a sale (a dispute of the board too): nothing moves until the decider's word. */
const isOpenClaim = (claim: Pick<SaleClaimRow, "state">) => claim.state === "asked" || claim.state === "owner";
/** The sale game is on: a draft, or one line at a time of a counted report. */
function isPlayed(report: Pick<BoardReport, "subject" | "handin">): boolean {
  const { gone, preview, phase } = standingOf(report);
  return !preview && !gone && (phase === "draft" || phase === "counted");
}

/** The board as the data alone makes it: the rest is of the moment and of the person's other shifts (`reportAt`). */
export type BoardStill = Pick<WbReportStill, "silentAt" | "takeable" | "ownBefore"> & {
  board: ShiftReportBoard;
  /** The lines it stands on, before anything is cut: what the press of its phase signs. */
  lines: readonly HandinVersionLine[];
};

/** The board of a shift as the reader may see it; null — no board for this shift (the right is off, or was granted after it began). Pure. */
export function boardOf(report: BoardReport, facts: BoardFacts | null, reader: BoardReader): BoardStill | null {
  const { subject, catalog, handin } = report;
  const { gone, preview, phase } = standingOf(report);
  if (facts === null || (preview && reader.actor.access !== "own")) return null;
  const actor: BoardActor = preview || gone ? { ...reader.actor, enabled: false } : reader.actor;
  const me = subject.shift.userId;
  const own = actor.access === "own";
  const latest = report.versions.at(-1) ?? null;
  const { candidates, proposals, names, fans, refs, decisions, beforeNotes } = facts;
  const candidate: CandidateRow | null = candidates.at(-1) ?? null;
  const ofCandidate = candidate === null ? [] : proposals.filter((one) => one.candidateId === candidate.id);

  // The lines the board stands on: the draft while it is edited, the candidate while it is checked and signed, the
  // version once counted. A reader without the draft sees the counted version only; so does everyone on a gone shift.
  let base: readonly HandinVersionLine[];
  if (gone || (!own && !reader.draftPreview)) base = latest?.lines ?? [];
  else if (phase === "confirm" && facts.signable !== null) base = facts.signable;
  else if (phase === "checking" && candidate !== null) base = candidate.lines;
  else if (phase === "counted" && latest !== null) base = latest.lines;
  else base = reader.draft ?? latest?.lines ?? [];
  const lines = base;
  const cut = reader.cutTo;
  const visible = (label: string | null) => label !== null && (cut === null || cut.has(label));
  base = base.filter((line) => line.transactionId !== null && visible(line.pageLabel) && !(cut !== null && nobodysNearLine(line)));

  // «После сдачи»: the person's by the rule and not held by what is checked or counted — it came after the hand-in, Hub
  // received it after (a candidate holds every sale the draft had at its cutoff), or it lies there at $0 with nothing on
  // it and the rule gave it to the person since (a colleague's «отдать», a decision): `holdsSale`.
  const heldIds = new Set(base.filter(holdsSale).map((line) => line.transactionId!));
  const late = own && !preview && phase !== "draft" && phase !== "fixing" && candidate !== null && reader.draft !== null
    ? reader.draft.filter((line) => line.transactionId !== null && !heldIds.has(line.transactionId) && line.group === "mine" && line.amountMills > 0
      && visible(line.pageLabel))
    : [];
  // Its $0 line gives way to the row «после сдачи».
  const lateIds = new Set(late.map((line) => line.transactionId!));
  base = base.filter((line) => !lateIds.has(line.transactionId!));
  const baseIds = new Set(base.map((line) => line.transactionId!));
  // Rows Hub's re-read added: the candidate re-made at the same cutoff names what the one before lacked.
  const previousCandidate = candidate === null ? null : candidates.find((one) => one.supersededBy === candidate.id && one.cutoffAt.getTime() === candidate.cutoffAt.getTime()) ?? null;
  const foundIds = new Set(previousCandidate === null || candidate === null ? [] : candidate.lines
    .flatMap((line) => (line.transactionId === null || previousCandidate.lines.some((one) => one.transactionId === line.transactionId) ? [] : [line.transactionId])));

  // The shift's pages, every one (a page with no sales too), then a page only a line names.
  const shiftLabels = subject.shift.pages.map((page) => page.pageLabel).filter((label) => visible(label));
  const labels = [...shiftLabels];
  for (const line of [...base, ...late]) if (line.pageLabel !== null && !labels.includes(line.pageLabel)) labels.push(line.pageLabel);
  // A gone shift's report: every page its version sums, a page with no line under it too.
  if (gone) for (const page of latest?.pages ?? []) if (visible(page.pageLabel) && !labels.includes(page.pageLabel)) labels.push(page.pageLabel);
  const pageIds = new Set(labels.map((label) => catalog.idOf.get(label)));

  const before = facts.before.filter((sale) => labels.includes(sale.pageLabel) && !baseIds.has(sale.transactionId));
  const sightings = facts.sightings.filter((one) => pageIds.has(one.pageId));

  // The counted version may contain no trace of a sale once a decision moves its share. Keep
  // the original report's evidence, never adding the moved money to the draft or receipt.
  const source = new Map<number, HandinVersionLine>();
  if (own && !preview && !gone && phase === "counted") {
    for (const version of [...candidates, ...report.versions]) {
      for (const line of version.lines) {
        if (line.transactionId !== null && line.amountMills > 0 && visible(line.pageLabel)) source.set(line.transactionId, line);
      }
    }
    for (const line of base) if (line.transactionId !== null && line.amountMills > 0) source.delete(line.transactionId);
  }
  const shifted = facts.moving.flatMap((row) => {
    const id = row.decision.transactionId;
    if (id === null || row.decision.kind !== "split" || row.shiftId === subject.shift.id || row.ownerSince !== null
      || (row.state !== "pending" && row.state !== "applied")) return [];
    const line = source.get(id);
    if (!line || line.pageLabel === null) return [];
    const share = splitShares(line.netMills, decisionShares(row.decision)).find((part) => part.userId === row.recipient);
    if (!share?.mills) return [];
    return [{ transactionId: id, mills: share.mills, model: catalog.info.get(line.pageLabel)?.modelName ?? line.pageLabel,
      landedShiftId: row.state === "applied" ? row.shiftId : null }];
  });
  const rowIds = new Set([...baseIds, ...late.map((line) => line.transactionId!)]);
  const ids = new Set([...rowIds, ...before.map((sale) => sale.transactionId)]);
  const ofSales = facts.claims.filter((claim) => claim.transactionId !== null && ids.has(claim.transactionId));
  const claims = ofSales.filter((claim) => claim.kind === "claim");
  const incomingClaims = claims.filter((claim) => isIncoming(claim, report));
  // The sales someone else's word settled or took to the decider (a take, an agreement, a dispute): one take per sale, a
  // word of the person's on them is the decider's (sale-claims.ts `settleTakeWithin`).
  const settledElsewhere = new Set(ofSales
    .filter((claim) => (claim.state === "agreed" || claim.state === "owner")
      && claim.claimantHandinId !== handin?.id && !(claim.claimantUserId !== null && subject.userIds.includes(claim.claimantUserId)))
    .map((claim) => claim.transactionId!));
  // A word names only a colleague of the sale's own page (the write checks it there).
  const colleagues = own ? colleaguesOf(facts.colleagues.filter((one) => pageIds.has(one.pageId))) : [];
  const worksPage = (userId: number, label: string | null) => facts.colleagues.some((one) => one.userId === userId && one.pageId === catalog.idOf.get(label ?? ""));
  // Who of them hands shifts in by the board: a question, «отдать» or «пополам» with anyone else goes to the decider.
  const onBoard = (userId: number) => facts.people.get(userId)?.submitsShiftSince != null;
  // «Олега» given and taken back: the colleague's own newest report says «не моё» of it.
  const takenBack = new Set(facts.words
    .filter((word) => word.statement === "not_mine"
      && [...base, ...late].some((line) => line.statement === "give" && line.transactionId === word.transactionId && line.toUserId === word.userId))
    .map((word) => word.transactionId));
  const people: People = {
    nameOf: (userId) => names.get(userId) ?? `#${userId}`,
    person: (userId) => {
      const name = names.get(userId) ?? `#${userId}`;
      return { userId, name, forms: personNameForms(name) };
    },
  };
  // Who decides is each sale's own (`deciderOf`): the lead of ITS page's model; the pot's and «стык смен» — the owner's.
  const ownerDecider = disputeDecider({ modelSlug: null });
  const deciderOfPage = (label: string | null) => facts.deciders.get(label ?? "") ?? ownerDecider;
  const deciderOfLine = (line: Pick<HandinVersionLine, "pageLabel" | "rule">) =>
    (line.rule.home === "pot" || line.rule.home === "decide" || line.rule.home === "nobody" ? ownerDecider : deciderOfPage(line.pageLabel));
  // The board's own (the first page's), for a text that names no sale.
  const decider = deciderOfPage(labels[0] ?? null);
  // «решил …»: the decision's own author — the owner («владелец»), else the lead by name.
  const decidedBy = (transactionId: number, line: Pick<HandinVersionLine, "pageLabel" | "rule">): string => {
    const author = decisions.get(transactionId)?.decidedByUserId ?? null;
    if (author === null) return deciderOfLine(line).words;
    if (facts.authorRoles.get(author) === "owner") return "владелец";
    return facts.authorNames.get(author) ?? deciderOfLine(line).words;
  };
  const decidedOwner = (transactionId: number): ShiftReportOwner | null => {
    const decision = decisions.get(transactionId);
    if (decision === undefined) return null;
    if (decision.kind === "pot") return owner("pot", null, people, me);
    if (decision.kind === "nobody") return owner("nobody", null, people, me);
    const other = decision.shares.find((share) => share.percent > 0 && !subject.userIds.includes(share.userId));
    return other === undefined ? null : owner("user", other.userId, people, me);
  };
  const editable = own && mayAct(actor, "edit", phase);
  const canNote = own && mayAct(actor, "note", phase);
  const counted = phase === "counted";

  // ── The sale game (PR-H2): how each sale's shares stand, and what the person may do with its row ──
  const playing = own && isPlayed(report);
  const openClaims = ofSales.filter((claim) => rowIds.has(claim.transactionId!) && isOpenClaim(claim));
  const disputeOf = (transactionId: number) => openClaims.find((claim) => claim.transactionId === transactionId) ?? null;
  // A sale whose dispute the decider closed «По правилу» (`closedByRule`): no new «Спор» and no take of it, as the server
  // refuses them (sale-moves.ts `saleFinalized`; review 2026-12, e).
  const ruledSales = new Set(ofSales.filter((claim) => closedByRule([claim])).map((claim) => claim.transactionId!));
  const nameOfShare = (userId: number) => facts.shareNames.get(userId) ?? people.nameOf(userId);
  const loginsOfShare = (userId: number) => facts.people.get(userId)?.userIds ?? [userId];
  const mineLogin = (userId: number) => subject.userIds.includes(userId);
  // The report's day paid, as Hub recorded it with its newest version: only «Оспорить у владельца» is left then.
  const dayPaid = counted && latest?.dayPaid === true;
  /** The rows a take of whose sale waits only for a shift to take it into (`reportAt`). */
  const takeable: string[] = [];
  /**
   * Who decides an open question of a sale, as `disputeDeciderOf` has it: one with no other side, a paid day's, one
   * carried over from the ledger — the owner; else the sale's own decider.
   */
  const claimDeciderOf = (line: Pick<HandinVersionLine, "pageLabel" | "rule">, claim: Pick<SaleClaimRow, "sideUserId" | "escalatedWhy" | "kind"> | null) =>
    (claim !== null && (claim.sideUserId === null || claim.escalatedWhy === "paid" || claim.kind === "imported" || claim.kind === "question") ? ownerDecider : deciderOfLine(line));
  /** The decider's name in «спор у владельца» / «апелляция у Марты». */
  const deciderGen = (line: Pick<HandinVersionLine, "pageLabel" | "rule">, claim: Pick<SaleClaimRow, "sideUserId" | "escalatedWhy" | "kind"> | null) => {
    const one = claimDeciderOf(line, claim);
    return one.user === null ? "владельца" : one.user.forms.gen;
  };

  /**
   * The sale's open dispute or appeal for the row (`ShiftReportRow.dispute`): on Gengar's line until his deadline (the
   * setting on) while every open question of the sale is there (as `decideSaleAsArbiter` decides), else the decider's;
   * null — none of the decider's open.
   */
  const disputeWireOf = (transactionId: number): ShiftReportRow["dispute"] => {
    const open = openClaims.filter((claim) => claim.transactionId === transactionId);
    const owned = open.filter((claim) => claim.state === "owner");
    if (owned.length === 0) return null;
    if (facts.onArbiter.has(transactionId)) {
      const until = Math.min(...owned.map((claim) => claim.arbiterUntil!.getTime()));
      return { at: "gengar", until: new Date(until).toISOString(), appeal: false };
    }
    return { at: "decider", until: null, appeal: owned.some((claim) => claim.escalatedWhy === "appeal") };
  };

  /** The person is a side of the sale's question: open now, or one the decision standing decided (its losing side too). */
  const sideOfDispute = (transactionId: number, decisionId: number | null) => {
    const sides = (claim: { claimantUserId: number | null; sideUserId: number | null }) =>
      [claim.claimantUserId, claim.sideUserId].some((userId) => userId !== null && mineLogin(userId));
    const open = disputeOf(transactionId);
    if (open !== null && sides(open)) return true;
    return decisionId !== null && [...claims, ...openClaims].some((claim) => claim.transactionId === transactionId && claim.decisionId === decisionId && sides(claim));
  };

  /** What the person may do with a row of their own board, and how its shares stand (`ShiftReportGame`). */
  const gameOf = (line: HandinVersionLine, isLate: boolean): ShiftReportGame | undefined => {
    if (!playing || line.transactionId === null || line.rule.reason === "authors_pending") return undefined;
    const id = line.transactionId;
    const sale = facts.sales.get(id);
    if (sale === undefined) return undefined;
    const decision = decisions.get(id);
    const current = currentSharesOf(sale, decision) ?? [];
    const mills = splitShares(sale.netMills, current);
    const shares = current
      .map((share, index) => ({ userId: share.userId, name: nameOfShare(share.userId), forms: personNameForms(nameOfShare(share.userId)), percent: share.percent, mills: mills[index]?.mills ?? 0, mine: mineLogin(share.userId) }))
      .sort((a, b) => Number(b.mine) - Number(a.mine) || b.percent - a.percent || a.userId - b.userId);
    const minePercent = shares.filter((share) => share.mine).reduce((sum, share) => sum + share.percent, 0);
    const ownersWord = decision !== undefined && facts.ownersWord.has(decision.id);
    // Closed «По правилу»: no «Спор» and no take any more; «Отдать…» and «Не моя» stay (review 2026-12, e).
    const ruled = ruledSales.has(id);
    const movable = current.length > 0 && !ownersWord && (decision === undefined || decision.kind === "split");
    const disputed = disputeOf(id) !== null;
    // Of the sale's people (S-5, as `ofSale`): only they read that it is disputed, its decision's line and its why.
    const ours = isLate || line.amountMills > 0 || line.rule.shareMills > 0 || minePercent > 0 || sideOfDispute(id, decision?.id ?? null);
    // An owner's decision from before the lines is his word: line 3 (review 2026-12, j).
    const gameLine = decision?.line ?? (ownersWord ? 3 : null);
    const recipients = colleagues.filter((one) => worksPage(one.userId, line.pageLabel) && onBoard(one.userId)).map((one) => people.person(one.userId));
    const words = decision === undefined ? null : moveWordsOf(decision);
    const gainer = words === null ? [] : loginsOfShare(words.toUserId);
    const canWithdraw = decision?.line === 1 && decision.movedByUserId !== null && mineLogin(decision.movedByUserId) && !disputed
      && facts.deliveries.filter((row) => row.decision.id === decision.id && gainer.includes(row.recipient)).every((row) => row.state === "pending");
    const received = decision?.line === 1 && words !== null && gainer.some(mineLogin);
    const ruleLine = decision === undefined && line.group === "mine" && line.amountMills > 0 && line.settled === undefined && !line.disputed;
    // Gengar's decision: either side of it (the one it gave nothing too) may take it to the decider while the day is unpaid;
    // only an appeal already open stands in the way (an open question of the chatters does not).
    const appealed = openClaims.some((claim) => claim.transactionId === id && claim.state === "owner" && claim.escalatedWhy === "appeal");
    const appealable = decision?.line === 2 && !appealed && (minePercent > 0 || sideOfDispute(id, decision.id));
    const actions: ShiftReportGame["actions"] = [];
    if (!isLate && phase === "draft") {
      if (minePercent > 0 && movable && !disputed && recipients.length > 0) actions.push("give");
      // A share a colleague's move gave: «Не моя» sends it back (the draft's word, the move undone).
      if (received && minePercent > 0 && !disputed && facts.deliveries.some((row) => row.decision.id === decision.id && row.state === "pending" && mineLogin(row.recipient))) actions.push("not_mine");
      if (canWithdraw) actions.push("withdraw");
      // The owner's share delivered to this draft: «Не моя» declines it (he hears of it), «Вернуть себе» takes it back.
      if (decision !== undefined && ownersWord) {
        const delivered = facts.deliveries.filter((row) => row.decision.id === decision.id && mineLogin(row.recipient));
        if (delivered.some((row) => row.state === "pending")) actions.push("not_mine");
        if (delivered.some((row) => row.state === "declined")) actions.push("mine");
      }
      if (appealable) actions.push("appeal");
    } else if (!isLate && phase === "counted" && dayPaid) {
      // Gengar's decision on a paid day has no appeal: the money is out (the server says `day_paid`).
      if (!disputed && !ownersWord && decision?.line !== 2 && (minePercent > 0 || line.netMills > 0)) actions.push("dispute");
    } else if (!isLate && phase === "counted") {
      if (minePercent > 0 && movable && !disputed) {
        if (recipients.length > 0) actions.push("give");
        if (ruleLine || received) actions.push("not_mine");
        if (ruleLine) actions.push("pot");
      }
      // A sale of the pot is the owner's: nobody takes it into a shift.
      if (minePercent === 0 && !disputed && !ruled && line.rule.home !== "pot") takeable.push(`t${id}`);
      if (!disputed && !ownersWord && decision?.line !== 2) actions.push("dispute");
      if (canWithdraw) actions.push("withdraw");
      if (appealable) actions.push("appeal");
    }
    return {
      // Someone else's sale (S-5): the shares and the presses as they stand, never that it is disputed, its decision or
      // who made it (review 2026-12, g).
      decisionId: ours ? decision?.id ?? null : null,
      line: ours ? gameLine : null,
      shares,
      recipients,
      actions: ruled ? actions.filter((one) => one !== "dispute") : actions,
      // A decider's why is for the people of the sale: a share of it, or a side of its dispute (never a «Рядом» reader).
      why: decision !== undefined && (gameLine === 2 || gameLine === 3) && (minePercent > 0 || sideOfDispute(id, decision.id)) ? decision.note : null,
      disputed: ours && disputed,
      dayPaid,
    };
  };

  /** The person's part of a sale in percent: their share as the game stands, else as its decision gives it. */
  const minePercentOf = (id: number, game: ShiftReportGame | undefined) => game?.shares.filter((share) => share.mine).reduce((sum, share) => sum + share.percent, 0)
    ?? decisions.get(id)?.shares.filter((share) => mineLogin(share.userId)).reduce((sum, share) => sum + share.percent, 0) ?? 0;
  /**
   * The person is of the sale's people (review 2026-12, S-5): the line counts here, the rule or a share of it is theirs,
   * or they are a side of its question. Only they read its dispute and Gengar's verdict on the row, as only they read the
   * decider's why (`gameOf`): never a reader of a «Рядом» row at $0.
   */
  const ofSale = (line: HandinVersionLine, game: ShiftReportGame | undefined, amount: number) => {
    const id = line.transactionId!;
    return amount > 0 || line.rule.shareMills > 0 || minePercentOf(id, game) > 0 || sideOfDispute(id, decisions.get(id)?.id ?? null);
  };

  /**
   * The row's grey words in the sale game (owner, 2026-12-01), by the decision's line and whose move it was; null — the
   * rule's words as before. Names carry no gender: «отдали Боре», «от Бори целиком», «решение Марты».
   */
  const gameWords = (line: HandinVersionLine, game: ShiftReportGame | undefined, amount: number): string | null => {
    const id = line.transactionId!;
    const open = disputeOf(id);
    const ours = ofSale(line, game, amount);
    // A dispute on Gengar's line (PR-H3) says so on the row of both its sides, whoever opened it: the decider sees it
    // only when his time is over.
    const onLine = disputeWireOf(id);
    if (ours && onLine?.at === "gengar" && onLine.until !== null) return `спор у Генгара, ответит до ${moscowClock(new Date(onLine.until))}`;
    // Every open question of the sale says itself on the row, unless a strip under it does (the person's own question,
    // a colleague's word on the person's sale): someone else's dispute of a sale the person holds a share of too.
    if (ours && open !== null && open.id !== askOf(id)?.id && open.id !== incomingOf(id)?.id) {
      if (open.state === "asked") return "вопрос по продаже ждёт ответа";
      return `${open.escalatedWhy === "appeal" ? "апелляция" : "спор"} у ${deciderGen(line, open)}`;
    }
    const decision = decisions.get(id);
    if (decision === undefined || decision.kind !== "split") return null;
    const mine = minePercentOf(id, game);
    // A share of the person's that lives in another report (it came there, or comes to the next shift): this one holds $0.
    if (amount === 0 && mine > 0 && counted) {
      const mineRow = facts.deliveries.find((row) => row.decision.id === decision.id && mineLogin(row.recipient))
        ?? null;
      if (mineRow?.state === "applied" && mineRow.shiftId !== subject.shift.id && mineRow.reportDate !== null) return `перешла в смену ${dayWords(mineRow.reportDate)}`;
      if (mineRow?.state === "pending") return "придёт в следующую смену";
    }
    if (decision.line === 1) {
      const words = moveWordsOf(decision);
      const mover = decision.movedByUserId;
      const formsOf = (userId: number) => personNameForms(nameOfShare(userId));
      if (mover !== null && mineLogin(mover) && words !== null) {
        // Three holders or more: the person's own part alone, never a colleague's part written to one of them.
        const holders = new Set(decision.shares.filter((share) => share.percent > 0).map((share) => loginsOfShare(share.userId)[0] ?? share.userId)).size;
        return mine === 0 ? `отдали ${formsOf(words.toUserId).dat}` : holders > 2 ? `ваши ${mine}%` : `делите с ${formsOf(words.toUserId).ins} ${mine}/${100 - mine}`;
      }
      if (words !== null && loginsOfShare(words.toUserId).some(mineLogin) && mover !== null) {
        // Delivered here from the move (a line of the landing shift, not of the sale's own): when the sale was.
        if (line.added && (line.rule.reason === "owner_split" || line.rule.reason === "owner_claim")) return `пришла от ${formsOf(mover).gen} (${dayWords(moscowDayOfMs(Date.parse(line.occurredAt!)))})`;
        return mine === 100 ? `от ${formsOf(mover).gen} целиком` : `договорились: вам ${mine}%`;
      }
      return mine > 0 ? `договорились: вам ${mine}%` : "договорились без вас";
    }
    // Someone else's verdict says nothing of itself (S-5): the row says whose the sale is now (`rowOf`).
    if (decision.line === 2) return !ours ? null : mine > 0 && mine < 100 ? `решил Генгар: вам ${mine}%` : mine === 100 ? "решил Генгар: ваша" : "решил Генгар";
    if (decision.line === 3) {
      // Someone else's decision says nothing of itself either (S-5): whose the sale is now (`rowOf`).
      if (!ours) return null;
      const who = decidedBy(id, line);
      const head = who === "владелец" ? `решил ${who}` : `решение ${personNameForms(who).gen}`;
      return mine > 0 && mine < 100 ? `${head}: вам ${mine}%` : head;
    }
    return null;
  };

  const askOf = (transactionId: number) => claims.find((claim) => claim.transactionId === transactionId && claim.claimantHandinId === handin?.id && claim.state !== "withdrawn") ?? null;
  // A dispute of the board (`move`) is no colleague's word on the person's sale: the row says it itself (the sale game).
  const incomingOf = (transactionId: number) => incomingClaims.find((claim) => claim.transactionId === transactionId) ?? null;
  const proposalOf = (transactionId: number): ProposalRow | null => {
    const mine = proposals.filter((one) => one.transactionId === transactionId && one.kind === "owner_change");
    const late = mine.find((one) => one.state === "late");
    if (late) return late;
    return candidate === null ? null : mine.find((one) => one.candidateId === candidate.id) ?? null;
  };
  const noteProposalOf = (transactionId: number) => (candidate === null ? null : ofCandidate.find((one) => one.transactionId === transactionId && one.kind === "note") ?? null);

  const rowOf = (line: HandinVersionLine, mode: "base" | "late"): ShiftReportRow => {
    const id = line.transactionId!;
    const platform = platformOf(catalog.info.get(line.pageLabel ?? "")?.platform);
    const fansly = platform === "fansly";
    const ref = refs.get(id) ?? null;
    const ruleWords = ruleWordsOfLine(line, names);
    const rule = ruleOwner(line, people, me);
    const isLate = mode === "late";
    const amount = isLate ? 0 : line.amountMills;
    const game = gameOf(line, isLate);
    const played = isLate ? null : gameWords(line, game, amount);
    const ask = askOf(id);
    const incoming = incomingOf(id);
    const proposal = proposalOf(id);
    const noteProposal = noteProposalOf(id);
    // A question nobody was asked of (a card the person disagreed with, a word with no other side, a word on a sale
    // someone else's word already settled or disputed) is the decider's straight away; one with no second side — the
    // owner's (review round 2, N5).
    const cardDispute = ask !== null && ask.answer === null
      && ((ask.origin === "draft" && ask.escalatedWhy === "disagree") || (ask.state === "owner" && ask.escalatedWhy === "double"));
    // A take: the colleague's sale written to the person by their word alone (owner, 2026-11-21); of the person's own
    // sale, written by a colleague — the reader is told.
    // A word on a sale the colleague's already paid day counts: the owner's at once, nobody asked (sale-claims.ts).
    const paidDay = ask !== null && ask.answer === null && ask.state === "owner" && ask.escalatedWhy === "paid";
    const taken = ask !== null && isTake(ask);
    const takenFromMe = incoming !== null && isTake(incoming) && incoming.claimantUserId !== null;
    // Of the sale's people (S-5): only they read its dispute, its decider and who decided it.
    const ours = isLate || ofSale(line, game, amount);
    // A dispute of the board (no report of the claimant) is decided as any: a paid day's and one with no other side — the
    // owner's. Someone else's dispute names no decider of its own (review 2026-12, g).
    const boardDispute = ours ? disputeOf(id) : null;
    const rowDecider = ask !== null && (ask.sideUserId === null || paidDay) ? ownerDecider
      : boardDispute !== null && ask === null ? claimDeciderOf(line, boardDispute) : deciderOfLine(line);
    // A card of whose the sale is, outranked by a decision or an agreement made since: «решено иначе», it changes nothing.
    const superseded = proposal !== null && proposal.state !== "declined" && cardSuperseded(proposal, line);
    let current = lineOwner(line, people, me);
    // Someone else's verdict or decision at $0 (S-5): whose the sale is now, never who decided it nor that it was disputed.
    const decidedBySomeone = (decisions.get(id)?.line ?? 3) !== 1 && decisions.has(id);
    if (!ours && played === null && amount <= 0 && decidedBySomeone) current = decidedOwner(id) ?? current;
    let reason = "";
    const oldWay = ask !== null && ask.sideUserId !== null && ask.escalatedWhy === "no_side" && (ask.state === "owner" || ask.state === "asked") && !onBoard(ask.sideUserId);
    if (oldWay && ask !== null && ask.sideUserId !== null) {
      // The other side hands shifts in the old way: the decider decides, no day of silence runs.
      current = ask.statement === null ? owner("user", ask.sideUserId, people, me) : ask.statement === "share" ? owner("share", ask.sideUserId, people, me) : rule;
      reason = `${people.nameOf(ask.sideUserId)} сдаёт смену по-старому, решит ${rowDecider.words}`;
    } else if (line.statement === "give" && takenBack.has(id) && line.toUserId != null) {
      current = owner("nobody", null, people, me);
      reason = `${people.nameOf(line.toUserId)} не взял`;
    } else if (isLate) {
      current = { ...owner("me", null, people, me), words: "после сдачи" };
      // It lands in the person's next shift by itself (the sale game: no «Досдать»).
      reason = "после сдачи: придёт в следующую смену";
    } else if (played !== null) {
      reason = played;
      if (amount <= 0) current = decidedOwner(id) ?? current;
    } else if (ask !== null && ask.answer === null && (ask.state === "asked" || ask.state === "owner") && ask.silenceAt === null) {
      current = rule;
      reason = paidDay && ask.sideUserId !== null ? `день ${personNameForms(people.nameOf(ask.sideUserId)).gen} уже выплачен, решит ${rowDecider.words}`
        : ask.sideUserId === null || cardDispute ? `ждём: решит ${rowDecider.words}` : `ждём ответа ${personNameForms(people.nameOf(ask.sideUserId)).gen}`;
    } else if (ask !== null && ask.answer === "disagree" && ask.state === "owner" && ask.sideUserId !== null) {
      current = rule;
      reason = `${people.nameOf(ask.sideUserId)} не согласен, решит ${rowDecider.words}`;
    } else if (ask !== null && ask.state === "agreed" && ask.sideUserId !== null) {
      reason = taken && ask.answer === null ? `по правилу ${personNameForms(people.nameOf(ask.sideUserId)).gen}, записали вы` : `${people.nameOf(ask.sideUserId)} согласился`;
    } else if (incoming !== null && (incoming.state === "asked" || incoming.state === "owner") && incoming.claimantUserId !== null) {
      reason = `${people.nameOf(incoming.claimantUserId)} оспаривает`;
    } else if (takenFromMe && incoming !== null && incoming.claimantUserId !== null) {
      // Whose it counts as now: the colleague's, or half with them.
      current = owner(incoming.statement === "share" ? "share" : "user", incoming.claimantUserId, people, me);
      reason = "по правилу ваша";
    } else if (proposal?.state === "accepted" && line.settled === undefined) {
      reason = "Вы приняли предложение Генгара";
    } else if (line.settled === "owner" && ours) {
      // Decided by the decider («отдано владельцем» when delivered/given by the owner; else «решил владелец»).
      reason = amount > 0 && (line.rule.reason === "owner_claim" || (line.added && line.statement === null))
        ? "отдано владельцем"
        : `решил ${decidedBy(id, line)}`;
      // The losing side: whose the decision made it — a colleague, the pot, nobody — never «моя» at $0 (round 2, P3).
      if (amount <= 0) current = decidedOwner(id) ?? current;
    } else if (!sameOwner(current, rule)) {
      reason = `по правилу ${rule.kind === "me" ? "ваша" : rule.words}`;
    } else if (amount <= 0) {
      reason = ruleWords;
    }
    const askWire = ask === null ? null : {
      claimId: ask.id,
      to: ask.sideUserId === null || cardDispute || paidDay ? "owner" as const : "colleague" as const,
      toUser: ask.sideUserId === null || cardDispute || paidDay ? null : people.person(ask.sideUserId),
      want: ask.statement === "share" && ask.shareWithUserId !== null ? owner("share", ask.shareWithUserId, people, me) : owner("me", null, people, me),
      note: ask.claimantNote ?? "",
      state: askState(ask),
      answerNote: ask.answerNote,
      // No deadline: a colleague is told, never asked (owner, 2026-11-21).
      answerBy: null,
      decision: ask.decisionId === null ? null : "решение владельца",
      oldWay,
      ...(taken ? { taken: true } : {}),
    };
    const incomingWire = incoming === null || incoming.claimantUserId === null ? null : {
      claimId: incoming.id,
      from: people.person(incoming.claimantUserId),
      statement: incoming.statement === "share" ? "share" as const : "mine" as const,
      note: incoming.claimantNote,
      state: incoming.state === "asked" ? "asked" as const : incoming.state === "owner" ? "disputed" as const : "settled" as const,
      canAnswer: own && !gone && incoming.kind === "claim" && incoming.answer === null && (incoming.state === "asked" || (incoming.state === "agreed" && incoming.silenceAt !== null)),
      answer: incoming.answer,
      answerBy: null,
      ...(takenFromMe ? { taken: true } : {}),
    };
    // The side's notice wants them while it is open (a week, unanswered); «Не согласен» stays under the row after.
    const noticeOpen = incomingWire !== null && incomingWire.canAnswer && (incoming!.state === "asked" || facts.notices.has(incoming!.id));
    const shownProposal = proposal ?? noteProposal;
    const proposalWire = shownProposal === null ? null : {
      id: shownProposal.id,
      kind: shownProposal.kind,
      from: shownProposal.kind === "owner_change" ? wordOwner(shownProposal.fromWord, shownProposal.fromUserId, line, people, me) : null,
      to: shownProposal.kind === "owner_change" ? wordOwner(shownProposal.toWord, shownProposal.toUserId, line, people, me) : null,
      note: shownProposal.note,
      deltaMills: superseded && shownProposal === proposal ? 0 : shownProposal.deltaMills,
      ...(superseded && shownProposal === proposal ? { superseded: true } : {}),
      why: shownProposal.why,
      state: shownProposal.state,
      afterCounted: shownProposal.afterCounted,
      by: "Генгар",
    };
    const noteText = line.note ?? (noteProposal !== null && noteProposal.state !== "declined" ? noteProposal.note : null);
    const noteBy = line.noteByAgent === true || (line.note === null && noteText !== null) ? "agent" as const : "person" as const;
    // A sale after the hand-in wants nothing of the person: it comes to their next shift by itself (the sale game).
    const attention = noticeOpen
      || (phase === "confirm" && shownProposal !== null && shownProposal.state === "proposed" && !superseded)
      || (proposal?.state === "late" && !superseded);
    return {
      key: `t${id}`,
      transactionId: id,
      pageLabel: line.pageLabel!,
      platform,
      platformRef: ref?.ref ?? null,
      refLabel: fansly && ref !== null ? `#…${ref.ref.slice(-4)}` : null,
      kind: line.kind,
      siteWords: siteWordsOf(platform, line.kind),
      fan: fans.get(id) ?? { fanRef: null, name: null, username: null, alias: null },
      occurredAt: line.occurredAt ?? new Date(0).toISOString(),
      netMills: line.netMills,
      grossMills: fansly || ref === null ? null : ref.grossMills,
      rule: { owner: rule, reason: line.rule.reason, words: ruleWords, ...(line.rule.waitsUntil !== undefined ? { waitsUntil: line.rule.waitsUntil } : {}) },
      owner: current,
      statement: line.statement,
      reasonWords: reason,
      ticked: amount > 0,
      amountMills: amount,
      before: null,
      late: isLate,
      ask: askWire,
      incoming: incomingWire,
      proposal: proposalWire,
      note: noteText === null ? null : { text: noteText, by: noteBy, byName: noteBy === "agent" ? "Генгар" : people.nameOf(me) },
      sighting: null,
      // A sale a colleague wrote to themself: the reader's own words on it change nothing while the take stands (it
      // counts as written); «Не согласен» under the row is their word.
      // A decision that stands in a draft: no word of the draft over it (the card's presses instead, 409 `decided` else).
      editable: line.rule.reason !== "authors_pending" && editable && !isLate && !takenFromMe && !(phase === "draft" && decisions.has(id)),
      canNote: canNote && !isLate,
      attention,
      // A sale the person's own word settled (a take that stands, an agreement) has no menu either: the home is theirs
      // by that word, and the owner's menu of their own sale would say another thing over it — «Отменить» takes a take back.
      choices: line.rule.reason !== "authors_pending" && editable && !isLate && !takenFromMe && !(ask !== null && ask.state === "agreed") && !(phase === "draft" && decisions.has(id)) ? choicesOf(line, current) : [],
      foundByHub: foundIds.has(id),
      decider: rowDecider,
      ...(game === undefined ? {} : { game }),
      dispute: ours ? disputeWireOf(id) : null,
      reversal: facts.reversals.get(id) ?? null,
    };
  };

  /**
   * What a row's «чья» menu offers, and what each choice does and writes (R-board §3, §4; arena round 3: the board on both
   * sides): a colleague with the board is told, the sale written at once (owner, 2026-11-21); anyone else — the decider.
   * `via`: a question about someone else's sale (`ask`), else the line's word (`line`).
   */
  function choicesOf(line: HandinVersionLine, current: ShiftReportOwner): NonNullable<ShiftReportRow["choices"]> {
    const rule = ruleOwner(line, people, me);
    const decider = deciderOfLine(line);
    const is = (one: ShiftReportOwner) => sameOwner(one, current);
    const hintOf = (one: ShiftReportOwner, asks: { words: string } | null) => (sameOwner(one, rule) ? "по правилу" : asks?.words ?? "");
    // A sale someone else already took, disputed or had decided: one take per sale — the decider decides.
    const settled = line.transactionId !== null && (settledElsewhere.has(line.transactionId) || decisions.has(line.transactionId));
    const askOf = (userId: number | null, pot: boolean): { to: "colleague" | "decider"; user: ReturnType<People["person"]> | null; words: string } | null => {
      if (pot) return { to: "decider", user: null, words: `решит ${decider.words}` };
      if (userId === null) return null;
      if (!onBoard(userId)) return { to: "decider", user: people.person(userId), words: `${people.nameOf(userId)} сдаёт смену по-старому, решит ${decider.words}` };
      if (settled) return { to: "decider", user: people.person(userId), words: `решит ${decider.words}` };
      return { to: "colleague", user: people.person(userId), words: `сообщим ${personNameForms(people.nameOf(userId)).dat}` };
    };
    if (line.group !== "mine") {
      // Someone else's sale: the rule's own word (back to it), «Моя» and «Пополам с <держатель>», each of the two a
      // question (a nobody's sale is mine at once, with the one line of why the server asks for: owner, 2026-11-26). A
      // sale that waits for its PPV's sender is that colleague's.
      const holder = line.rule.toUserId ?? (line.rule.home === "waiting" ? line.rule.senderUserId : null);
      const pot = line.rule.home === "pot" || line.rule.home === "decide";
      const mine = owner("me", null, people, me);
      const mineAsks = askOf(holder, pot && holder === null);
      // «Моя» asks whoever holds the sale; a nobody's sale is the person's at once, by the word with its line of why.
      const out: NonNullable<ShiftReportRow["choices"]> = [
        { owner: rule, asks: null, hint: "", current: is(rule), via: "line" },
        { owner: mine, asks: mineAsks, hint: "", current: is(mine), via: mineAsks === null ? "line" : "ask" },
      ];
      if (holder !== null) {
        const half = owner("share", holder, people, me);
        out.push({ owner: half, asks: askOf(holder, false), hint: "", current: is(half), via: "ask" });
      }
      return out.map((one) => ({ ...one, hint: hintOf(one.owner, one.asks) }));
    }
    // One's own sale: «Моя» (only where the rule gives it all: one's own half is no word «моё» takes), «Пополам с
    // <коллега страницы>», «<коллега страницы>», «Общак», «Ничья», each the line's word; with a colleague without the
    // board «пополам» and «отдать» go to the decider.
    const out: NonNullable<ShiftReportRow["choices"]> = [];
    const mine = owner("me", null, people, me);
    if (rule.kind === "me" || is(mine)) out.push({ owner: mine, asks: null, hint: hintOf(mine, null), current: is(mine), via: "line" });
    const ofPage = colleagues.filter((one) => worksPage(one.userId, line.pageLabel));
    for (const colleague of ofPage) {
      const half = owner("share", colleague.userId, people, me);
      const asks = onBoard(colleague.userId) ? null : askOf(colleague.userId, false);
      out.push({ owner: half, asks, hint: hintOf(half, asks), current: is(half), via: "line" });
    }
    for (const colleague of ofPage) {
      const theirs = owner("user", colleague.userId, people, me);
      const asks = onBoard(colleague.userId) ? null : askOf(colleague.userId, false);
      out.push({ owner: theirs, asks, hint: hintOf(theirs, asks), current: is(theirs), via: "line" });
    }
    const pot = owner("pot", null, people, me);
    out.push({ owner: pot, asks: null, hint: `решит ${decider.words}`, current: is(pot), via: "line" });
    const nobody = owner("nobody", null, people, me);
    out.push({ owner: nobody, asks: null, hint: hintOf(nobody, null), current: is(nobody), via: "line" });
    return out;
  }

  const sightingRow = (one: SaleSightingRow): ShiftReportRow => {
    const label = catalog.labelOf.get(one.pageId) ?? String(one.pageId);
    const platform = platformOf(catalog.info.get(label)?.platform);
    const added = one.addedHandinId !== null && one.addedHandinId === handin?.id;
    // Fansly's list names a sale by its type code («2010»): read as Hub's kind, as every other row's, so the words are the site's.
    const kind = platform === "fansly" && /^\d{1,9}$/.test(one.kind) ? mapFanslyTransactionType(Number(one.kind)) : one.kind;
    // Added, it counts on the board while it is edited; a version takes it only once Hub holds the sale.
    const counts = added && (phase === "draft" || phase === "fixing");
    return {
      key: `s${one.id}`,
      transactionId: null,
      pageLabel: label,
      platform,
      platformRef: one.platformRef,
      refLabel: platform === "fansly" ? `#…${one.platformRef.slice(-4)}` : null,
      kind,
      siteWords: siteWordsOf(platform, kind),
      fan: { fanRef: one.fanRef, name: one.fanName, username: one.fanRef, alias: null },
      occurredAt: one.occurredAt.toISOString(),
      netMills: one.netMills,
      grossMills: platform === "fansly" ? null : one.grossMills,
      rule: { owner: owner("me", null, people, me), reason: "sighting", words: "Hub не поймал" },
      owner: added ? owner("me", null, people, me) : { ...owner("me", null, people, me), words: "нет в Hub" },
      statement: null,
      reasonWords: added ? "добавили вы, Hub сверит" : "Hub не поймал",
      ticked: counts,
      amountMills: counts ? one.netMills : 0,
      before: null,
      late: false,
      ask: null,
      incoming: null,
      proposal: null,
      note: null,
      sighting: { id: one.id, seenAt: one.firstSeenAt.toISOString(), added },
      editable: false,
      canNote: false,
      attention: !added,
    };
  };

  const ownBefore: BoardStill["ownBefore"] = [];
  const beforeRow = (sale: (typeof before)[number]): ShiftReportRow => {
    const platform = platformOf(sale.platform);
    const ref = refs.get(sale.transactionId) ?? null;
    const holder = sale.home?.shares[0]?.userId ?? null;
    const whose = holder === null ? owner("nobody", null, people, me) : subject.userIds.includes(holder) ? owner("me", null, people, me) : owner("user", holder, people, me);
    // The person's own sale of another shift of theirs: that shift's report holds it, and the words name it.
    const ownShare = sale.home?.shares.find((share) => subject.userIds.includes(share.userId)) ?? null;
    if (holder !== null && ownShare !== null) ownBefore.push({ key: `t${sale.transactionId}`, shiftId: ownShare.shiftId });
    const words = holder === null ? "" : ownShare !== null ? OWN_BEFORE_WORDS : `смена ${personNameForms(people.nameOf(holder)).gen}`;
    return {
      key: `t${sale.transactionId}`,
      transactionId: sale.transactionId,
      pageLabel: sale.pageLabel,
      platform,
      platformRef: ref?.ref ?? null,
      refLabel: platform === "fansly" && ref !== null ? `#…${ref.ref.slice(-4)}` : null,
      kind: sale.kind,
      siteWords: siteWordsOf(platform, sale.kind),
      fan: sale.fan,
      occurredAt: sale.occurredAt.toISOString(),
      netMills: sale.netMills,
      grossMills: platform === "fansly" || ref === null ? null : ref.grossMills,
      rule: { owner: whose, reason: sale.home?.reason ?? "", words },
      owner: whose,
      statement: null,
      reasonWords: words,
      ticked: false,
      amountMills: 0,
      before: { user: holder === null ? null : people.person(holder) },
      late: false,
      ask: null,
      incoming: null,
      proposal: null,
      // The shift before wrote why: the next one reads it at once.
      note: (() => {
        const written = beforeNotes.get(sale.transactionId);
        return written === undefined ? null : { text: written.note, by: subject.userIds.includes(written.userId) ? "person" as const : "other" as const, byName: people.nameOf(written.userId) };
      })(),
      sighting: null,
      editable: false,
      canNote: false,
      attention: false,
      reversal: facts.reversals.get(sale.transactionId) ?? null,
    };
  };

  const byTimeDesc = (a: ShiftReportRow, b: ShiftReportRow) => b.occurredAt.localeCompare(a.occurredAt);
  const allRows = [...base.map((line) => rowOf(line, "base")), ...late.map((line) => rowOf(line, "late")), ...sightings.map(sightingRow)];
  // The sums as a version makes them (`reportSums`): «мимо площадки» the owner confirmed counts on its page — what the
  // board shows and what «Подтверждаю» signs are one number. A reader cut to their pages never sees «мимо площадки».
  // A gone shift's report: the sums its version stored («мимо площадки» as it holds it, never the live list), never made
  // again from its lines (a version may sum a page with no line under it) — whole for a reader of the whole report, its
  // projection to a reader cut to their pages (`reportSeenBy`: the lines of those pages, no «мимо площадки»).
  let sums: { pages: Array<{ pageLabel: string; amountMills: number }>; totalMills: number };
  if (gone && latest !== null) {
    sums = cut === null
      ? { pages: latest.pages.map((page) => ({ pageLabel: page.pageLabel, amountMills: page.amountMills })), totalMills: latest.totalMills }
      : reportSums(latest.lines.filter((line) => visible(line.pageLabel) && !nobodysNearLine(line)), latest.pages.map((page) => page.pageLabel).filter(visible));
  } else {
    const offPlatform = cut !== null ? [] : report.offPlatform.filter((line) => line.pageLabel == null || visible(line.pageLabel));
    sums = reportSums(allRows.map((row) => ({ pageLabel: row.pageLabel, amountMills: row.amountMills })), labels, offPlatform);
  }
  const columns = labels.map((label) => {
    const rows = allRows.filter((row) => row.pageLabel === label).sort(byTimeDesc);
    const folded = before.filter((sale) => sale.pageLabel === label).map(beforeRow).sort(byTimeDesc);
    const holders = [...new Set(folded.flatMap((row) => (row.before?.user ? [row.before.user.userId] : [])))].filter((id) => !subject.userIds.includes(id));
    return {
      pageLabel: label,
      platform: platformOf(catalog.info.get(label)?.platform),
      pageHandle: null,
      modelName: catalog.info.get(label)?.modelName ?? null,
      rows,
      before: { count: folded.length, until: subject.shift.startedAt.toISOString(), people: holders.map((id) => people.person(id)), rows: folded },
      marked: rows.filter((row) => row.ticked).length,
      of: rows.length,
      sumMills: sums.pages.find((page) => page.pageLabel === label)?.amountMills ?? 0,
      attention: rows.some((row) => row.attention),
    };
  });

  const models = new Set(labels.map((label) => catalog.info.get(label)?.modelSlug).filter((slug): slug is string => slug !== undefined));
  const offShift = [...catalog.info.entries()]
    .filter(([label, info]) => models.has(info.modelSlug) && !labels.includes(label) && visible(label))
    .map(([pageLabel, info]) => ({ pageLabel, platform: platformOf(info.platform) }))
    .sort((a, b) => a.pageLabel.localeCompare(b.pageLabel));

  const reviewed = candidate !== null && candidate.expectedReviewerPersonId !== null;
  // «Проверка нашла изменения»: the person signed the hand-in and the check changed the report — Hub re-made the
  // candidate with what it found (a re-made one is never signed), or the signature was not applied (Gengar's card, a
  // colleague's answer, a decision since). The same hand-in: the candidates of its cutoff, the events since it.
  const signatureDeclined = own && phase === "confirm" && candidate !== null && handin !== null && candidate.signed === null
    && (candidates.some((one) => one.signed !== null && one.cutoffAt.getTime() === candidate.cutoffAt.getTime()) || facts.signatureDeclined);
  const candidateWire = candidate === null ? null : {
    id: candidate.id,
    number: candidate.number,
    madeAt: candidate.madeAt.toISOString(),
    by: candidate.door === "telegram" ? "со слов, через Генгара" : people.nameOf(candidate.actorUserId ?? me),
    door: candidate.door,
    cutoffAt: candidate.cutoffAt.toISOString(),
    count: candidate.lines.filter((line) => line.amountMills > 0).length,
    totalMills: candidate.totalMills,
    hub: hubOf(candidate),
    gengar: {
      // As at the hand-in: how long he has been reading is the moment's (`reportAt`).
      state: gengarState({ reviewed, answeredAt: candidate.gengarAnsweredAt, clean: candidate.gengarClean, handedInAt: candidate.madeAt, now: candidate.madeAt }),
      since: candidate.madeAt.toISOString(),
      answeredAt: candidate.gengarAnsweredAt?.toISOString() ?? null,
      proposals: ofCandidate.filter((one) => one.kind === "owner_change").length,
      notes: ofCandidate.filter((one) => one.kind === "note").length,
    },
    superseded: candidate.supersededAt !== null,
    signed: candidate.signed !== null,
    signatureDeclined,
  };

  const flat = columns.flatMap((column) => column.rows);
  // What waits for an answer (never a sale after the hand-in: it comes to the next shift by itself).
  const waiting = flat.filter((row) => (row.ask !== null && (row.ask.state === "asked" || row.ask.state === "disputed"))
    || (row.incoming !== null && row.incoming.state !== "settled") || (row.sighting !== null && !row.sighting.added))
    .map((row) => ({
      key: row.key, transactionId: row.transactionId, pageLabel: row.pageLabel,
      fanName: (row.fan.alias && /[\p{L}\p{N}]/u.test(row.fan.alias) ? row.fan.alias : null) ?? row.fan.name ?? row.fan.username,
      netMills: row.netMills,
      why: row.ask !== null ? "ask" as const : row.incoming !== null ? "incoming" as const : "sighting" as const,
    }));
  const nowMills = sums.totalMills;
  const wasMills = phase === "confirm" && candidate !== null && candidate.totalMills !== nowMills ? candidate.totalMills
    : phase === "fixing" && latest !== null && latest.totalMills !== nowMills ? latest.totalMills : null;
  const canConfirm = own && mayAct(actor, "confirm", phase) && candidate !== null && candidate.supersededAt === null;
  const lateCards = proposals.some((one) => one.kind === "owner_change" && one.state === "late");
  const previousComment = previousShiftComment(
    facts.previous.filter((one) => one.pageLabels.some((label) => shiftLabels.includes(label))), modelsOfPages(catalog, shiftLabels),
  );
  const previousName = previousComment === null ? "" : facts.previousNames.get(previousComment.userId) ?? `#${previousComment.userId}`;
  const board: ShiftReportBoard = {
    phase,
    chip: SHIFT_REPORT_PHASE_CHIPS[phase],
    offShift,
    columns,
    candidate: candidateWire,
    totals: { count: flat.filter((row) => row.ticked).length, nowMills, wasMills },
    waiting,
    colleagues: colleagues.map((one) => ({ userId: one.userId, name: one.name, forms: personNameForms(one.name) })),
    decider,
    canConfirm,
    needsMe: own && !gone && (phase === "confirm" || flat.some((row) => row.incoming?.canAnswer === true && row.attention) || lateCards),
    handedInAt: candidate?.madeAt.toISOString() ?? null,
    countedAt: latest?.submittedAt.toISOString() ?? null,
    preview,
    otherShifts: [],
    movedShares: shifted.map((item) => {
      const fan = fans.get(item.transactionId);
      return { ...item, fan: fan?.alias || fan?.name || fan?.username || "Фан без имени" };
    }),
    arriving: null,
    openShiftId: null,
    collectionStops: [],
    // A gone shift's day paid is the person's and the owner's to read, never a reader cut to their pages.
    dayPaid: gone && cut !== null ? false : dayPaid,
    previous: previousComment === null ? null : {
      user: { userId: previousComment.userId, name: previousName, forms: personNameForms(previousName) },
      comment: previousComment.comment,
      at: previousComment.at.toISOString(),
    },
    post: !own || gone || latest === null ? null : {
      copiedAt: handin?.postCopiedAt?.toISOString() ?? null,
      seen: null,
      // A counted report changes only by one line's quiet version (the sale game): never «Пост изменился», nobody is
      // asked to fix a post for it.
      changedSinceCopy: false,
      // Each model's post by its own button: copied or not.
      models: reader.posts.map((post) => {
        const copy = reader.postCopies.find((one) => one.modelSlug === post.modelSlug) ?? null;
        return { modelSlug: post.modelSlug, modelName: post.modelName, copiedAt: copy?.copiedAt.toISOString() ?? null, changedSinceCopy: false };
      }),
      late: false,
    },
  };
  const silentAt = candidateWire?.gengar.state === "reading" ? checkEndsAt(candidate!.madeAt).toISOString() : null;
  return { board, silentAt, takeable, ownBefore, lines };
}

/**
 * «От прошлой смены» (0432): the latest earlier shift of the last day (`HANDOVER_MS`) whose comment speaks to one of this shift's models — its own, else
 * its general one (`modelComment`) — and what it says to them: one text for one model or the same text for all, else
 * «Model: text» of each model joined by « · ». A shift that holds only model B never reads what was written for model A.
 * `rows` the newest first. Pure.
 */
export function previousShiftComment<T extends { comment: string; modelComments: Readonly<Record<string, string>> }>(
  rows: readonly T[],
  models: ReadonlyArray<{ slug: string; name: string }>,
): (T & { comment: string }) | null {
  const found = rows.find((row) => models.some((model) => modelComment(row, model.slug).trim() !== ""));
  if (found === undefined) return null;
  return { ...found, comment: commentText(found, models, { line: (name, text) => `${name}: ${text}`, separator: " · " }) };
}

/** Whether two versions' page sums differ (what a post's lines say). Pure. */
export function postPagesDiffer(a: ReadonlyArray<{ pageLabel: string; amountMills: number }>, b: ReadonlyArray<{ pageLabel: string; amountMills: number }>): boolean {
  const of = (pages: ReadonlyArray<{ pageLabel: string; amountMills: number }>) => new Map(pages.filter((page) => page.amountMills !== 0).map((page) => [page.pageLabel, page.amountMills]));
  const left = of(a);
  const right = of(b);
  return left.size !== right.size || [...left].some(([label, amount]) => right.get(label) !== amount);
}

function askState(claim: SaleClaimRow): "asked" | "agreed" | "disputed" | "silence" | "decided" | "withdrawn" {
  if (claim.state === "withdrawn") return "withdrawn";
  if (claim.state === "decided") return "decided";
  // Settled without the colleague's answer (a take; before, a day of silence) until they say «Понятно».
  if (claim.state === "agreed") return claim.silenceAt !== null && claim.answer === null ? "silence" : "agreed";
  if (claim.state === "owner" && claim.answer === "disagree") return "disputed";
  return "asked";
}

function wordOwner(word: ProposalRow["fromWord"], userId: number | null, line: HandinVersionLine, people: People, me: number): ShiftReportOwner {
  switch (word) {
    case "mine": return owner("me", null, people, me);
    case "share": return owner("share", userId, people, me);
    case "give": return owner("user", userId, people, me);
    case "pot": return owner("pot", null, people, me);
    case "not_mine": return owner("nobody", null, people, me);
    default: return ruleOwner(line, people, me);
  }
}

/** Hub's check of a candidate as the board says it. */
export function hubOf(candidate: Pick<CandidateRow, "hubCheck">): NonNullable<ShiftReportBoard["candidate"]>["hub"] {
  const pages = candidate.hubCheck.map((page) => ({ ...page, at: page.at ?? null }));
  const any = (state: string) => pages.some((page) => page.state === state);
  // «сошлись» only when every page proved it: no pages (nothing asked) is «Hub не сверил», never «сошлись».
  const state = pages.length === 0 ? "unchecked" as const
    : any("running") ? "running" as const : any("statement") ? "statement" as const : any("unchecked") ? "unchecked" as const : any("found") ? "found" as const : "matched" as const;
  return {
    state,
    pages,
    foundCount: pages.reduce((sum, page) => sum + page.foundCount, 0),
    foundMills: pages.reduce((sum, page) => sum + page.foundMills, 0),
  };
}

/** Whether Hub's check of a candidate is still reading a page. */
export function hubPending(candidate: Pick<CandidateRow, "hubCheck">): boolean {
  return candidate.hubCheck.some((page) => page.state === "running" || page.state === "statement");
}

/**
 * The cards of «отдать» whose colleague hands shifts in the old way (no board): by transaction, the colleague. Such a gift
 * is the decider's (a Telegram post knows decisions, not agreements): it is never settled in the colleague's favour.
 */
export async function oldWayGives(db: Database, proposals: ReadonlyArray<Pick<ProposalRow, "kind" | "toWord" | "toUserId" | "transactionId">>): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const proposal of proposals) {
    if (proposal.kind !== "owner_change" || proposal.toWord !== "give" || proposal.toUserId === null) continue;
    const colleague = await findHandinPersonOfUser(db, proposal.toUserId);
    if (colleague?.submitsShiftSince == null) out.set(proposal.transactionId, proposal.toUserId);
  }
  return out;
}

/**
 * What «Подтверждаю» would sign now: the ONE computation the board shows in «Подтвердите» and `confirmShiftReport`
 * writes, so the person signs exactly what they see. The lines (`signedLines`: settlements as of now, the person's
 * comments now, the cards kept), «мимо площадки» with the owner's confirmed sums on their pages, the page sums, the
 * total and the count. `db` — the caller's transaction (the confirmation's turn) or the pool (the board's read).
 */
export async function signableOf(db: Database, input: { subject: Subject; catalog: PageCatalog; handin: HandinRow; candidate: CandidateRow; bySignature?: boolean }) {
  const { subject, catalog, handin, candidate } = input;
  // The hand-in signature predates the agent's notes. Keep them on the board without
  // adding them to the signed lines or recording an acceptance on the person's behalf.
  const proposals = (await listHandinProposals(db, handin.id)).filter((one) =>
    one.candidateId === candidate.id && (!input.bySignature || one.kind !== "note"));
  const marks = await listHandinMarks(db, handin.id);
  const facts = await draftFacts(db, subject, handin, catalog, candidate.cutoffAt, marks, candidate.lines);
  const draft = draftLines(facts, marks);
  const candidateLines = candidate.lines.filter((line) => line.transactionId === null || !facts.unavailableDeliveries.has(line.transactionId));
  // The cards kept are written as the person's words at «Подтверждаю» — never one a decision or an agreement outranks.
  const settledNow = new Map(withSettlementsNow(candidateLines, draft).flatMap((line) => (line.transactionId === null ? [] : [[line.transactionId, line] as const])));
  const applied = proposals.filter((one) => {
    const line = settledNow.get(one.transactionId);
    return line !== undefined && appliesToLine(line, one);
  });
  const oldWay = await oldWayGives(db, applied);
  // The sales a dispute holds now: the draft's, and the candidate's the draft has not (a sale it no longer offers).
  const inDraft = new Set(facts.classified.map((one) => one.sale.transactionId));
  const outside = candidateLines.flatMap((line) => (line.transactionId === null || inDraft.has(line.transactionId) ? [] : [line.transactionId]));
  const held = new Set([...(facts.held ?? []), ...await heldSalesOf(db, outside)]);
  const lines = signedLines({ candidate: candidateLines, draft, proposals, notes: new Map(marks.map((mark) => [mark.transactionId, mark.note])), oldWay, held });
  const offPlatform = offPlatformOfRows(await listOffPlatform(db, handin.id), catalog.labelOf);
  const sums = reportSums(lines, candidate.pages.map((page) => page.pageLabel), offPlatform);
  return { lines, offPlatform, sums, count: lines.filter((line) => line.amountMills > 0).length, proposals, applied, oldWay };
}

/**
 * Shares given to the person that wait for a shift of theirs (pending, not the owner's yet, not bound to the shift named:
 * its report holds them already), by sale: their part of each by the decision (`splitShares`), never 0. The one rule of
 * the board's «Придёт в вашу следующую смену» and of «Найти продажу»'s «уже ждёт вашей смены» (review 2026-12, B-9).
 */
export async function arrivingShares(db: Database, userIds: readonly number[], exceptShiftId: number | null = null): Promise<Map<number, number>> {
  const bySale = new Map<number, number>();
  const waiting = (await listSaleDeliveries(db, { userIds, pendingOnly: true, linkedOnly: true }))
    .filter((row) => row.ownerSince === null && row.decision.kind === "split" && (exceptShiftId === null || row.shiftId !== exceptShiftId));
  if (waiting.length === 0) return bySale;
  const sales = new Map((await listHandinSalesByIds(db, waiting.map((row) => row.decision.transactionId!))).map((sale) => [sale.transactionId, sale]));
  for (const row of waiting) {
    const sale = sales.get(row.decision.transactionId!);
    if (sale === undefined) continue;
    const share = splitShares(sale.netMills, decisionShares(row.decision)).find((one) => one.userId === row.recipient);
    if (share === undefined || share.mills === 0) continue;
    bySale.set(sale.transactionId, (bySale.get(sale.transactionId) ?? 0) + share.mills);
  }
  return bySale;
}

/** The board's shares that wait for the person's next shift (`arrivingShares`): how many sales, and their sum. Null — none. */
export async function arrivingOf(db: Database, userIds: readonly number[]): Promise<{ count: number; mills: number } | null> {
  const bySale = await arrivingShares(db, userIds);
  if (bySale.size === 0) return null;
  return { count: bySale.size, mills: [...bySale.values()].reduce((sum, one) => sum + one, 0) };
}

const decisionShares = (decision: Pick<SaleDecisionRow, "shares">) => decision.shares.filter((share) => share.percent > 0);
