import { SALE_TAKE_NOTICE_DAYS, SHIFT_REPORT_CHECK_MINUTES, type ShiftReportPhase } from "@agency_hub_core/contracts";
import type { HandinStatement, HandinVersionLine, ProposalRow, SaleClaimRow, TakeNoticeFacts } from "@agency_hub_core/db";

import { ConflictError } from "./errors.ts";
import { lineAmount, type Statement } from "./shift-handin-rules.ts";
import type { SaleHomeKind, SaleHomeReason } from "./sale-rule.ts";

/**
 * The «Отчёт» board's rules (products plan 2026-11-13, package R), pure: the phases and who may do what in each, when
 * the check lets the person confirm, what a version made at «Подтверждаю» counts with Gengar's proposals, and what a
 * take of a colleague's sale is. No database (tests/shift-report-phases.test.ts); shift-report-board.ts reads and
 * writes.
 *
 *   draft     «Черновик»     the person edits; «Сдать смену» records a candidate; a move of their own share
 *   checking  «Проверка»     Hub and Gengar check it; read only
 *   confirm   «Подтвердите»  «Подтверждаю» makes the version; «Вернуть в черновик»
 *   counted   «Учтён»        closed (the sale game, PR-H2): one line at a time — a move, «Не моя», «В общак»,
 *                            «Спор» — and a late card of Gengar; never «Исправить» or «Досдать» any more
 *   fixing    «Правка»       never entered now: a report left in it from before is closed by the board's pass
 *
 * Only the person confirms: no agent door has a confirm, and a colleague, a team lead or the owner reading the board
 * may do nothing on it (a colleague answers a question about a sale on their OWN board).
 */

export type BoardAction =
  | "edit" // a tick, «чья», a «нет в Hub» added
  | "note" // a sale's comment, the shift's comment
  | "ask" // «Спросить …», «Отменить»
  | "handIn" // «Сдать смену», «Сдать заново»
  | "confirm" // «Подтверждаю»
  | "reopen" // «Вернуть в черновик» (from «Подтвердите» only)
  | "move" // the sale game: a move of one's own share, its «Отменить», «Не моя» / «В общак» on a counted line, «Спор»
  | "answerProposal"; // «Не согласен», «Вернуть правку», «Принять»

export interface BoardActor {
  /** own — the shift's person; read — anyone else (owner, team lead, colleague). */
  access: "own" | "read";
  /** person — a session or the extension's device token; agent — a key «со слов». */
  kind: "person" | "agent";
  /** The person's right `submits_shift` for this shift. */
  enabled: boolean;
}

const PERSON_ACTIONS: Record<ShiftReportPhase, readonly BoardAction[]> = {
  draft: ["edit", "note", "ask", "handIn", "move"],
  checking: [],
  confirm: ["note", "confirm", "reopen", "answerProposal"],
  // A counted report is closed: never back to editing; one line at a time, each a quiet version (the sale game).
  counted: ["answerProposal", "move"],
  // Never entered any more (the sale game): a report left in «Правка» from before still takes its person's words and
  // hand-in until the board's pass closes it (`closeLegacyFixing`); the board shows it read only.
  fixing: ["edit", "note", "ask", "handIn"],
};

/** An agent writes the person's words «со слов» and hands in a candidate; it never confirms, reopens or answers a card. */
const AGENT_ACTIONS: readonly BoardAction[] = ["edit", "note", "handIn"];

/** Whether the actor may do the action on a report in this phase. */
export function mayAct(actor: BoardActor, action: BoardAction, phase: ShiftReportPhase): boolean {
  if (actor.access !== "own" || !actor.enabled) return false;
  if (actor.kind === "agent") return AGENT_ACTIONS.includes(action) && (phase === "draft" || phase === "fixing");
  return PERSON_ACTIONS[phase].includes(action);
}

/** The board the person pressed on is not the one there is: nothing is written, and the route answers 409 with the fresh one. */
export class BoardConflictError extends ConflictError {
  constructor(readonly shiftId: number, message: string, reason: "phase" | "report_changed" | "line_changed") {
    super(message, { reason });
  }
}

/**
 * A change the phase does not take now (ticks and «чья» in «Проверка», «Подтвердите», «Учтён»). «Вернуть в черновик» is
 * the way back from «Подтвердите»; a counted report changes one line at a time (a move, «Спор»).
 */
export class PhaseConflictError extends BoardConflictError {
  constructor(shiftId: number, phase: ShiftReportPhase) {
    super(shiftId, `Not now: the report is in «${phase}»`, "phase");
  }
}

/**
 * What the person saw (`expected`, the hash their screen had) against what is read now, under the caller's locks. A
 * client that sends none (an older ChatGoose, a screen not read of the rows) is held by the other checks alone.
 */
export function requireSeen(shiftId: number, expected: string | undefined, now: string | null, what: "report_changed" | "line_changed"): void {
  if (expected === undefined || expected === now) return;
  throw new BoardConflictError(shiftId, "Отчёт изменился, посмотрите ещё раз", what);
}

/**
 * The event of a signature at «Сдать смену» the server did not apply (the check changed the report, or the
 * confirmation refused): the board then says «Проверка нашла изменения: проверьте и подтвердите».
 */
export const SHIFT_REPORT_SIGNATURE_DECLINED_EVENT = "shift_report.signature_declined";

/**
 * Whether the check lets the person confirm: Hub has no page still reading and Gengar answered (or nobody reviews the
 * shift's pages) — or the server's timer: 10 minutes since the hand-in, whatever is still running.
 */
export function checkLetsConfirm(input: { handedInAt: Date; now: Date; hubPending: boolean; gengarPending: boolean }): boolean {
  if (!input.hubPending && !input.gengarPending) return true;
  return input.now.getTime() >= checkEndsAt(input.handedInAt).getTime();
}

/** The check of a hand-in holds the person no longer than until then. */
export const checkEndsAt = (handedInAt: Date) => new Date(handedInAt.getTime() + SHIFT_REPORT_CHECK_MINUTES * 60_000);

/** Gengar's state on the board. */
export function gengarState(input: { reviewed: boolean; answeredAt: Date | null; clean: boolean | null; handedInAt: Date; now: Date }): "idle" | "reading" | "found" | "clean" | "silent" {
  if (input.answeredAt !== null) return input.clean === true ? "clean" : "found";
  if (!input.reviewed) return "idle";
  return input.now.getTime() >= checkEndsAt(input.handedInAt).getTime() ? "silent" : "reading";
}

/** How long the side's notice of a take stays open unanswered («Ждут вас», the board's amber row). */
export const TAKE_NOTICE_MS = SALE_TAKE_NOTICE_DAYS * 86_400_000;

/**
 * A take (owner, 2026-11-21): a person's «Моя» / «Пополам с …» on a colleague's sale counts at once — no day of silence,
 * nobody asked. A claim asked of a colleague settles for the one who said it the moment it is met (the board's own
 * request, else the pass); a question with nobody to ask (the pot, the owner's) is the decider's and never does.
 */
export function takeSettles(claim: { kind: string; state: string; sideUserId: number | null }): boolean {
  return claim.kind === "claim" && claim.state === "asked" && claim.sideUserId !== null;
}

/**
 * A take that stands: settled for the one who said it by their word alone (`silence_at`), neither disputed nor
 * decided. The side may still say «Понятно» or «Не согласен»; the taker may take it back.
 */
export function isTake(claim: { kind: string; state: string; silenceAt: Date | null }): boolean {
  return claim.kind === "claim" && claim.state === "agreed" && claim.silenceAt !== null;
}

/** Only unanswered unilateral takes younger than `SALE_TAKE_NOTICE_DAYS` can need attention. */
export function inTakeNoticeWindow(claim: Pick<SaleClaimRow, "kind" | "state" | "silenceAt" | "answer" | "sideUserId">, now: Date): boolean {
  return isTake(claim) && claim.answer === null && claim.sideUserId !== null
    && now.getTime() - claim.silenceAt!.getTime() < TAKE_NOTICE_MS;
}

/** A split can give the colleague a share. Without a counted report, «Моя» and a draft ask are against the
 * holder by construction. A version's «Пополам» can go either way: read the holder at hand-in. */
export function takeReducedShare(claim: Pick<SaleClaimRow, "statement" | "claimantVersion" | "sideUserId">, { reduced, rule }: TakeNoticeFacts): boolean {
  if (reduced !== null) return reduced;
  if (claim.statement === "mine") return true;
  if (claim.statement !== "share" || claim.sideUserId === null) return false;
  return claim.claimantVersion === null || rule?.toUserId === claim.sideUserId
    || (rule?.home === "waiting" && rule.senderUserId === claim.sideUserId);
}

/** The word a statement is to the arithmetic of a line (`lineAmount`): given away and to the pot count as «не моё». */
export function arithmeticStatement(statement: HandinStatement | null): Statement | null {
  return statement === "give" || statement === "pot" ? "not_mine" : statement;
}

/** A line with another word: what it counts then, by the same arithmetic the draft uses. Pure. */
export function lineWithWord(
  line: HandinVersionLine,
  word: { statement: HandinStatement | null; shareWithUserId?: number | null; toUserId?: number | null },
): HandinVersionLine {
  const amount = lineAmount({
    group: line.group,
    netMills: line.netMills,
    shareMills: line.rule.shareMills,
    homeKind: line.rule.home as SaleHomeKind,
    homeReason: line.rule.reason as SaleHomeReason,
    statement: arithmeticStatement(word.statement),
    alreadyIn: line.alreadyIn !== null,
    claimed: line.added && line.group === "mine" && line.statement === "mine",
  });
  const next: HandinVersionLine = {
    ...line,
    statement: word.statement,
    shareWithUserId: word.statement === "share" ? word.shareWithUserId ?? null : null,
    toUserId: word.statement === "give" ? word.toUserId ?? null : null,
    amountMills: amount.amountMills,
    disputed: amount.disputed,
  };
  if (amount.claimedMills === undefined) delete next.claimedMills;
  else next.claimedMills = amount.claimedMills;
  delete next.settled;
  return next;
}

/** A proposal on its line: whose (owner_change) or a comment Gengar wrote (note, only where the person wrote none). Pure. */
export function lineWithProposal(line: HandinVersionLine, proposal: Pick<ProposalRow, "kind" | "toWord" | "toUserId" | "note">): HandinVersionLine {
  if (proposal.kind === "note") {
    if (line.note !== null && line.note.trim() !== "") return line;
    return { ...line, note: proposal.note, noteByAgent: true };
  }
  if (proposal.toWord === null) return line;
  if (proposal.toWord === "rule") return lineWithWord(line, { statement: null });
  return lineWithWord(line, {
    statement: proposal.toWord,
    shareWithUserId: proposal.toWord === "share" ? proposal.toUserId : null,
    toUserId: proposal.toWord === "give" ? proposal.toUserId : null,
  });
}

/** What a proposal changes in the person's sum. Pure. */
export function proposalDelta(line: HandinVersionLine, proposal: Pick<ProposalRow, "kind" | "toWord" | "toUserId" | "note">): number {
  return lineWithProposal(line, proposal).amountMills - line.amountMills;
}

/** A money card needs an explicit yes and can only reduce the signer's own amount. */
export function appliesToLine(line: HandinVersionLine, proposal: Pick<ProposalRow, "kind" | "toWord" | "toUserId" | "note" | "state">): boolean {
  if (proposal.kind === "note") return proposal.state === "proposed";
  return proposal.state === "accepted" && !cardSuperseded(proposal, line) && proposalDelta(line, proposal) < 0;
}

export function confirmedLines(
  lines: readonly HandinVersionLine[],
  proposals: ReadonlyArray<Pick<ProposalRow, "transactionId" | "kind" | "toWord" | "toUserId" | "note" | "state">>,
): HandinVersionLine[] {
  return lines.map((line) => {
    let out = line;
    for (const proposal of proposals) {
      if (proposal.transactionId !== line.transactionId || !appliesToLine(out, proposal)) continue;
      out = lineWithProposal(out, proposal);
    }
    return out;
  });
}

/**
 * A card of whose the sale is, on a line a decision or an agreement settles: the settlement outranks it — the card
 * changes nothing and is shown «решено иначе» (round 2, N3). A note card is never superseded. Pure.
 */
export function cardSuperseded(proposal: Pick<ProposalRow, "kind">, line: Pick<HandinVersionLine, "settled">): boolean {
  return proposal.kind === "owner_change" && line.settled !== undefined;
}

/**
 * A candidate's lines with what changed since the hand-in outside the person's words, read in the confirmation's turn
 * (`lockSaleSettlements`): a decision, an agreement or a cancel of a sale (a line the draft now settles takes the draft's
 * amount; one settled before and not any more goes back to it), and the person's other reports — a sale another report
 * of theirs took meanwhile counts 0 here (`alreadyIn`), and a «долёт» the draft no longer offers leaves the version. The
 * sales and the words stay the candidate's: a sale counts in one report only (review 12.11, round 3). Pure.
 */
export function withSettlementsNow(lines: readonly HandinVersionLine[], draft: readonly HandinVersionLine[]): HandinVersionLine[] {
  const now = new Map(draft.flatMap((line) => (line.transactionId === null ? [] : [[line.transactionId, line] as const])));
  return lines.flatMap((line) => {
    const fresh = line.transactionId === null ? undefined : now.get(line.transactionId);
    if (fresh === undefined) return line.added ? [] : [line];
    if (fresh.alreadyIn !== null && line.alreadyIn === null) {
      const held: HandinVersionLine = { ...line, alreadyIn: fresh.alreadyIn, amountMills: 0, disputed: false };
      delete held.settled;
      delete held.claimedMills;
      return [held];
    }
    // A line that waits now and did not then (the person's «Не согласен» with a card since: the decider decides).
    if (fresh.settled === undefined && line.settled === undefined && fresh.disputed && !line.disputed && fresh.amountMills === 0) {
      return [{ ...line, amountMills: 0, disputed: true, ...(fresh.claimedMills === undefined ? {} : { claimedMills: fresh.claimedMills }) }];
    }
    // A line that counts, held by a dispute opened since or no longer (decided or closed): the hold follows the draft, the
    // candidate's amount stays (shift-report-draft.ts `facts.held`; review 2026-12, c) — whatever the draft counts now.
    if (fresh.settled === undefined && line.settled === undefined && line.amountMills > 0 && fresh.disputed !== line.disputed) {
      return [{ ...line, disputed: fresh.disputed }];
    }
    if (fresh.settled === undefined && line.settled === undefined) return [line];
    const next: HandinVersionLine = { ...line, amountMills: fresh.amountMills, disputed: fresh.disputed };
    if (fresh.settled === undefined) delete next.settled;
    else next.settled = fresh.settled;
    if (fresh.claimedMills === undefined) delete next.claimedMills;
    else next.claimedMills = fresh.claimedMills;
    return [next];
  });
}

/**
 * What «Подтверждаю» would sign now, line by line — the one computation the board's «Подтвердите» shows and the
 * confirmation writes: the candidate's sales and words, what was settled since the hand-in (`withSettlementsNow`), the
 * person's comment of each sale as it is now (a comment written in «Подтвердите» is signed, never dropped), the cards of
 * Gengar not declined, and «отдать» a colleague without the board as the person's «не моё» (`oldWay`: the decider's);
 * every line that counts its sale disputed exactly while a dispute holds it (`held`). Pure.
 */
export function signedLines(input: {
  candidate: readonly HandinVersionLine[];
  draft: readonly HandinVersionLine[];
  proposals: ReadonlyArray<Pick<ProposalRow, "transactionId" | "kind" | "toWord" | "toUserId" | "note" | "state">>;
  /** The person's comment of each sale now, by transaction (their marks); a sale with no mark keeps the candidate's. */
  notes: ReadonlyMap<number, string | null>;
  oldWay: ReadonlyMap<number, number>;
  /**
   * The sales an open dispute holds now (shift-report-draft.ts `heldSalesOf`: the draft's `facts.held`, and the
   * candidate's sales the draft has not): a line that counts one says it is disputed — settled by an agreement or not —
   * and one that counts a sale no dispute holds any more says it is not (R01, review 2026-12 c).
   */
  held: ReadonlySet<number>;
}): HandinVersionLine[] {
  const settled = withSettlementsNow(input.candidate, input.draft).map((line) => {
    if (line.transactionId === null || !input.notes.has(line.transactionId)) return line;
    const note = input.notes.get(line.transactionId) ?? null;
    if (note === line.note) return line;
    const next: HandinVersionLine = { ...line, note };
    delete next.noteByAgent;
    return next;
  });
  // A line that counts its sale after the cards says whether a dispute holds the sale now: a counted line is disputed
  // only by a hold (a waiting «моё» counts nothing), and a decision's settlement holds nothing (no dispute holds a sale
  // a decision stands on).
  return confirmedLines(settled, input.proposals)
    .map((line) => (line.transactionId !== null && input.oldWay.has(line.transactionId) && line.settled === undefined ? lineWithWord(line, { statement: "not_mine" }) : line))
    .map((line) => {
      if (line.transactionId === null || line.amountMills <= 0) return line;
      const held = input.held.has(line.transactionId);
      return line.disputed === held ? line : { ...line, disputed: held };
    });
}

/**
 * Whether what «Подтверждаю» would sign now is exactly what the person signed at «Сдать смену» (the candidate as handed
 * in): every sale's amount, every page's sum, every «мимо площадки» with its state. The total and the count alone are
 * not enough — a decision that moves $100 from one sale to another of the same page or of another page keeps both and
 * still changes what is paid for. Pure (tests/shift-report-phases.test.ts).
 */
export function sameAsSigned(
  signed: { lines: readonly Pick<HandinVersionLine, "transactionId" | "amountMills">[]; pages: readonly { pageLabel: string; amountMills: number }[]; offPlatform: readonly { id: number; amountMills: number; state: string; pageLabel?: string | null }[] },
  now: { lines: readonly Pick<HandinVersionLine, "transactionId" | "amountMills">[]; pages: readonly { pageLabel: string; amountMills: number }[]; offPlatform: readonly { id: number; amountMills: number; state: string; pageLabel?: string | null }[] },
): boolean {
  const sales = (lines: readonly Pick<HandinVersionLine, "transactionId" | "amountMills">[]) =>
    lines.filter((line) => line.amountMills !== 0).map((line) => `${line.transactionId ?? "-"}:${line.amountMills}`).sort().join("|");
  const pages = (rows: readonly { pageLabel: string; amountMills: number }[]) =>
    rows.filter((row) => row.amountMills !== 0).map((row) => `${row.pageLabel}:${row.amountMills}`).sort().join("|");
  const off = (rows: readonly { id: number; amountMills: number; state: string; pageLabel?: string | null }[]) =>
    rows.map((row) => `${row.id}:${row.amountMills}:${row.state}:${row.pageLabel ?? ""}`).sort().join("|");
  return sales(signed.lines) === sales(now.lines) && pages(signed.pages) === pages(now.pages) && off(signed.offPlatform) === off(now.offPlatform);
}

/**
 * Whether a line of what is checked or counted holds its sale: it counts it, or it carries the person's word, a dispute
 * or a settlement. A line at $0 with nothing on it («Рядом», nobody's) holds nothing: when the rule gives the sale to the
 * person after the hand-in — a colleague gave it, a decision — it comes «после сдачи» and lands in their next shift, as
 * a sale that came after does. `countLateSales` (packages/db shift-handin-check.ts) reads the same in SQL. Pure.
 */
export function holdsSale(line: Pick<HandinVersionLine, "amountMills" | "statement" | "disputed" | "settled">): boolean {
  return line.amountMills > 0 || line.statement !== null || line.disputed || line.settled !== undefined;
}

