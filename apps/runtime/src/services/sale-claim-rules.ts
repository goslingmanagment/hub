import { formatUsdFromMills } from "@agency_hub_core/shared";

import type { RuleMark, RuleSlot } from "./sale-rule.ts";
import { halvesOf, splitShares } from "./sale-rule.ts";
import { slotOccurrencesOf } from "./schedule-slots.ts";
import { dayWords, pageSums } from "./shift-handin-rules.ts";

/**
 * Заявки и договорённости (ecosystem plan 2026-11-12, package G), pure: which
 * statements of handed-in reports touch another person and who the other side
 * is, whether a claim still stands, what the people's statements and the
 * owner's decisions give the one rule as its inputs, and what a settled claim
 * makes of a report's version. No database (tests/sale-claim-rules.test.ts);
 * sale-claims.ts reads the reports and writes the claims.
 *
 * A claim is one of:
 *  - «моё» the report counts as disputed (F1 flags it: the rule or another
 *    person's handed-in report gives it to someone else): the other side is
 *    whom the rule gave it to at the hand-in, the sender of a PPV that waits,
 *    and every other person whose newest report counts it; none of them — the
 *    owner's alone (a pot's sale, one the facts do not settle);
 *  - «делим с …»: the colleague named;
 *  - a sale the newest reports count for more than its net, no claim between
 *    the two (kind double, the owner's at once): the later hand-in against the
 *    earlier one.
 * A lone «моё» on a junction sale the rule leaves to the owner and on a
 * nobody's sale is no claim: the rule settles the first (Go's marks), the
 * second counts plainly.
 */

/** A line of a report's newest version, as a claim reads it. */
export interface ReportLine {
  transactionId: number | null;
  pageLabel: string | null;
  netMills: number;
  amountMills: number;
  /** What a disputed «моё» claims while it counts nothing (review R2b-2). */
  claimedMills?: number | null;
  group: "mine" | "near";
  /** The person's word; on the board also `give` (to `toUserId`) and `pot` (0412). */
  statement: "mine" | "not_mine" | "share" | "give" | "pot" | null;
  shareWithUserId: number | null;
  /** With `give`: the colleague the sale was given to. */
  toUserId?: number | null;
  note: string | null;
  disputed: boolean;
  settled?: "agreed" | "owner";
  rule: { home: string; reason: string; shareMills: number; toUserId: number | null; senderUserId: number | null };
}

/** A report's newest version, as a claim reads it. */
export interface ReportView {
  handinId: number;
  shiftId: number;
  userId: number;
  version: number;
  submittedAt: number;
  lines: readonly ReportLine[];
}

export type ClaimKind = "claim" | "double";

/** A claim the reports make. */
export interface DerivedClaim {
  kind: ClaimKind;
  transactionId: number;
  pageLabel: string | null;
  claimantUserId: number;
  claimantHandinId: number;
  claimantShiftId: number;
  claimantVersion: number;
  statement: "mine" | "share" | null;
  shareWithUserId: number | null;
  note: string | null;
  claimedAt: number;
  /** The other side; null — nobody to ask: the owner's at once. */
  sideUserId: number | null;
  /** The side's report that counts the sale, if any. */
  sideShiftId: number | null;
  /** The sale's home as the claimant's version has it (the rule at the hand-in): known before `sale_homes` stores one. */
  home: string | null;
}

/** A line that holds its sale: it counts, or it claims it while disputed (counting nothing until settled). */
const counts = (line: ReportLine) => line.transactionId !== null && (line.amountMills > 0 || (line.claimedMills ?? 0) > 0);

/** The claims the newest versions of the handed-in reports make. Pure. */
export function deriveClaims(reports: readonly ReportView[]): DerivedClaim[] {
  const bySale = new Map<number, Array<{ report: ReportView; line: ReportLine }>>();
  for (const report of reports) {
    for (const line of report.lines) {
      if (!counts(line)) continue;
      const list = bySale.get(line.transactionId!) ?? [];
      list.push({ report, line });
      bySale.set(line.transactionId!, list);
    }
  }
  const out: DerivedClaim[] = [];
  const pairs = new Set<string>();
  const pairKey = (sale: number, a: number, b: number) => `${sale}:${Math.min(a, b)}:${Math.max(a, b)}`;
  const base = (report: ReportView, line: ReportLine) => ({
    transactionId: line.transactionId!,
    pageLabel: line.pageLabel,
    claimantUserId: report.userId,
    claimantHandinId: report.handinId,
    claimantShiftId: report.shiftId,
    claimantVersion: report.version,
    note: line.note,
    claimedAt: report.submittedAt,
    home: line.rule.home ?? null,
  });
  for (const [sale, held] of bySale) {
    for (const { report, line } of held) {
      if (line.settled !== undefined) continue;
      const others = held.filter((one) => one.report.userId !== report.userId);
      if (line.statement === "share" && line.shareWithUserId !== null && line.shareWithUserId !== report.userId) {
        const side = line.shareWithUserId;
        const sideReport = others.find((one) => one.report.userId === side)?.report ?? null;
        out.push({ ...base(report, line), kind: "claim", statement: "share", shareWithUserId: side, sideUserId: side, sideShiftId: sideReport?.shiftId ?? null });
        pairs.add(pairKey(sale, report.userId, side));
        continue;
      }
      // A «моё» that waits counts nothing and claims the sale; one that counts it (amount > 0) is no question: a counted
      // «моё» a dispute holds (`disputed`, its amount kept: review 2026-12, a) — never a claim of its own, nobody's to ask.
      if (line.statement !== "mine" || !line.disputed || line.amountMills > 0) continue;
      const sides = new Map<number, number | null>();
      if (line.rule.toUserId !== null && line.rule.toUserId !== report.userId) sides.set(line.rule.toUserId, null);
      if (line.rule.home === "waiting" && line.rule.senderUserId !== null && line.rule.senderUserId !== report.userId) sides.set(line.rule.senderUserId, null);
      // A colleague whose report counts the sale; one who only claims it too (a disputed «моё», counting nothing) holds
      // nothing to give: two takers are never asked of each other — one settlement per sale, with whoever holds it.
      for (const other of others) if (other.line.amountMills > 0) sides.set(other.report.userId, other.report.shiftId);
      for (const [userId, known] of sides) {
        const shiftId = known ?? others.find((one) => one.report.userId === userId)?.report.shiftId ?? null;
        out.push({ ...base(report, line), kind: "claim", statement: "mine", shareWithUserId: null, sideUserId: userId, sideShiftId: shiftId });
        pairs.add(pairKey(sale, report.userId, userId));
      }
      if (sides.size === 0) {
        out.push({ ...base(report, line), kind: "claim", statement: "mine", shareWithUserId: null, sideUserId: null, sideShiftId: null });
      }
    }
    // Counted for more than its net in all: a dispute by itself, the later hand-in against the earlier one.
    const total = held.reduce((sum, one) => sum + one.line.amountMills, 0);
    const net = held[0]!.line.netMills;
    if (total <= net) continue;
    const ordered = [...held].sort((a, b) => a.report.submittedAt - b.report.submittedAt || a.report.handinId - b.report.handinId);
    for (let later = 1; later < ordered.length; later += 1) {
      for (let earlier = 0; earlier < later; earlier += 1) {
        const a = ordered[later]!;
        const b = ordered[earlier]!;
        // Settled lines too: two settlements that each gave the whole sale count it twice (one per sale, sale-claims.ts).
        if (a.report.userId === b.report.userId || pairs.has(pairKey(sale, a.report.userId, b.report.userId))) continue;
        pairs.add(pairKey(sale, a.report.userId, b.report.userId));
        out.push({ ...base(a.report, a.line), kind: "double", statement: null, shareWithUserId: null, sideUserId: b.report.userId, sideShiftId: b.report.shiftId });
      }
    }
  }
  return out;
}

/** What a stored claim is, as `claimStands` reads it. */
export interface ClaimView {
  kind: "claim" | "double" | "imported" | "question";
  transactionId: number | null;
  claimantUserId: number | null;
  claimantHandinId: number | null;
  sideUserId: number | null;
  statement: "mine" | "share" | null;
  shareWithUserId: number | null;
  state: "asked" | "agreed" | "owner" | "decided" | "withdrawn";
  answer: "agree" | "disagree" | null;
  /** Settled by the claimant's word alone (a take): the side is told and has not objected. Absent — not so. */
  silenceAt?: Date | null;
  /** `move` — «Спор» on a sale of the board (the sale game, 0452): no report of the claimant holds it. Absent — a report's. */
  origin?: "version" | "draft" | "move";
  /** `appeal` — an appeal of Gengar's verdict (0452). Absent — not known. */
  escalatedWhy?: string | null;
}

/**
 * A dispute that holds its sale's payout (review 2026-12, P0-1 and b): an open claim of whose the sale is, or a double
 * count, gone to the decider (`owner`, Gengar's line too), while no decision stands on the sale (a decision holds it by
 * the ledger's own trigger, and settles the lines). Every handed-in line of the sale that counts says it is disputed
 * meanwhile, settled by an agreement or not, its amount kept (shift-report-draft.ts `heldSalesOf`). Pure.
 */
export function holdsPayout(claim: Pick<ClaimView, "kind" | "state">): boolean {
  return claim.state === "owner" && (claim.kind === "claim" || claim.kind === "double");
}

/**
 * A dispute of the board (`origin` move) or an appeal: it names no report of the claimant, so no report line holds it up
 * or takes it back — it stands while it waits (asked, or the decider's) and ends only by the decider (decided) or the
 * person's own «Отменить» (withdrawn). Pure.
 */
export function standsWithoutReport(claim: Pick<ClaimView, "origin" | "escalatedWhy">): boolean {
  return claim.origin === "move" || claim.escalatedWhy === "appeal";
}

/**
 * Whether a claim still stands: its report's newest version still counts the sale (a double: the reports still count it
 * for more than its net). A claim the owner decided or the person withdrew is over either way. Pure.
 */
export function claimStands(claim: ClaimView, reports: readonly ReportView[]): boolean {
  if (claim.kind === "imported") return claim.state === "owner";
  // A question the agent asked stands until it is answered, decided or closed.
  if (claim.kind === "question") return claim.state === "owner" || claim.state === "asked";
  if (claim.transactionId === null) return false;
  // A dispute of the board or an appeal: no report line of the claimant ever held it (the sale game, 0452).
  if (standsWithoutReport(claim)) return claim.state === "owner" || claim.state === "asked";
  const own = reports.find((report) => report.handinId === claim.claimantHandinId);
  const line = own?.lines.find((one) => one.transactionId === claim.transactionId);
  if (line === undefined || (line.amountMills <= 0 && (line.claimedMills ?? 0) <= 0)) return false;
  if (claim.kind === "claim") return true;
  const held = reports.flatMap((report) => report.lines.filter((one) => one.transactionId === claim.transactionId && one.amountMills > 0));
  return held.reduce((sum, one) => sum + one.amountMills, 0) > line.netMills;
}

/**
 * The people's statements as the rule's marks (each confirmed: in a handed-in report or an answer), by sale: the
 * newest version's statements of every report, and over them the claims' — the claimant's word while the claim
 * stands, the other side's agreement («не моё» to a «моё», «делим» back to a «делим»): by their answer, or by a take
 * that stands. Pure.
 */
export function ruleMarksOf(input: { reports: readonly ReportView[]; claims: readonly ClaimView[] }): Map<number, RuleMark[]> {
  const bySale = new Map<number, Map<number, RuleMark>>();
  const put = (sale: number, mark: RuleMark) => {
    const marks = bySale.get(sale) ?? new Map<number, RuleMark>();
    marks.set(mark.userId, mark);
    bySale.set(sale, marks);
  };
  // A question still open — asked of the other side, or waiting for the decider — decides nothing: the one who asked
  // says «моё» / «делим», and until the answer or the decision that word is no confirmed mark (the owner's rule «спорная
  // строка ждёт отдельно»; sale-rule.ts `RuleMark.confirmed`). Else a «стык смен» would go to the asker at once.
  // A dispute of the board (`move`) or an appeal holds nothing back: the sale stands as it is until the decider's word
  // (the sale game: money does not move until the verdict), so the claimant's own words stay as confirmed as they were.
  const open = new Set(input.claims
    .filter((claim) => claim.kind === "claim" && claim.transactionId !== null && claim.claimantUserId !== null && (claim.state === "asked" || claim.state === "owner")
      && !standsWithoutReport(claim))
    .map((claim) => `${claim.transactionId}:${claim.claimantUserId}`));
  const waits = (sale: number, userId: number) => open.has(`${sale}:${userId}`);
  // «Отдал Олегу» (R-board §3): the giver's «не моё» and the colleague's «моё», settled at once in his favour — the rule's
  // own marks, never around it — unless the colleague's own report says otherwise: his word, written after this pass of
  // gifts, wins («Олег не взял»: his «не моё», and the sale is nobody's). «В общак»: the giver's «не моё»; whether it
  // joins a pot is the owner's.
  for (const report of input.reports) {
    for (const line of report.lines) {
      if (line.transactionId === null || line.statement !== "give" || line.toUserId == null) continue;
      put(line.transactionId, { userId: line.toUserId, mark: "mine", shareWith: null, ownAmountMills: null, confirmed: true });
    }
  }
  for (const report of input.reports) {
    for (const line of report.lines) {
      if (line.transactionId === null || line.statement === null) continue;
      if (line.statement === "give" || line.statement === "pot") {
        put(line.transactionId, { userId: report.userId, mark: "not_mine", shareWith: null, ownAmountMills: null, confirmed: true });
        continue;
      }
      const claims = line.statement === "mine" || line.statement === "share";
      // A word on a sale «стык смен, решит владелец» decides nothing without his decision (review round 2, N4): the
      // junction is the owner's, never «по меткам чаттеров».
      const junction = line.rule.home === "decide";
      // A counted «моё» a dispute holds (amount > 0, disputed: review 2026-12, a) is no word that waits: it stays as
      // confirmed as it was, the sale where it stood until the decider's word.
      const held = line.statement === "mine" && line.disputed && line.amountMills > 0;
      put(line.transactionId, {
        userId: report.userId, mark: line.statement, shareWith: line.statement === "share" ? line.shareWithUserId : null, ownAmountMills: null,
        confirmed: !(claims && ((waits(line.transactionId, report.userId) && !held) || junction)),
      });
    }
  }
  for (const claim of input.claims) {
    if (claim.kind !== "claim" || claim.transactionId === null || claim.claimantUserId === null || claim.statement === null) continue;
    if (claim.state === "withdrawn" || claim.state === "decided") continue;
    // Open: the asker's word is there (from the draft too), unconfirmed — it decides nothing until answered or decided.
    put(claim.transactionId, {
      userId: claim.claimantUserId, mark: claim.statement, shareWith: claim.statement === "share" ? claim.shareWithUserId : null, ownAmountMills: null,
      confirmed: claim.state === "agreed",
    });
    // The side's agreement: their answer, or a take that stands (owner, 2026-11-21: a colleague's sale written to
    // oneself counts at once; told and not objecting, the side agrees until «Не согласен») — else every take would
    // read as «не в отчёте» for one and «по словам» for the other wherever the rule's home is shown.
    const takeStands = claim.state === "agreed" && claim.silenceAt != null;
    if ((claim.answer === "agree" || takeStands) && claim.sideUserId !== null) {
      put(claim.transactionId, claim.statement === "share"
        ? { userId: claim.sideUserId, mark: "share", shareWith: claim.claimantUserId, ownAmountMills: null, confirmed: true }
        : { userId: claim.sideUserId, mark: "not_mine", shareWith: null, ownAmountMills: null, confirmed: true });
    }
  }
  return new Map([...bySale].map(([sale, marks]) => [sale, [...marks.values()]]));
}

/** An owner's decision as the rule reads it. */
export interface DecisionView {
  /** off_platform names no sale: never an input of the rule. */
  kind: "split" | "nobody" | "pot" | "off_platform";
  shares: ReadonlyArray<{ userId: number; percent: number }>;
  pot: string | null;
  /** The sale's home when decided. */
  ruleHome: string | null;
}

/**
 * An owner's decision as the rule's inputs: a whole sale given on a sale that was nobody's is his claim of it
 * (`claimedBy`: it stops applying when later facts find a holder); any other split is `resolution` (it always
 * applies); «никому» and a pot are their own inputs. Pure.
 */
export function ruleDecisionOf(decision: DecisionView): { resolution: Array<{ userId: number; percent: number }> | null; claimedBy: number | null; ownerNobody: boolean; ownerPot: string | null } {
  if (decision.kind === "off_platform") return { resolution: null, claimedBy: null, ownerNobody: false, ownerPot: null };
  if (decision.kind === "nobody") return { resolution: null, claimedBy: null, ownerNobody: true, ownerPot: null };
  if (decision.kind === "pot") return { resolution: null, claimedBy: null, ownerNobody: false, ownerPot: decision.pot };
  const shares = decision.shares.filter((share) => share.percent > 0);
  if (shares.length === 1 && shares[0]!.percent === 100 && decision.ruleHome === "nobody") {
    return { resolution: null, claimedBy: shares[0]!.userId, ownerNobody: false, ownerPot: null };
  }
  return { resolution: shares.map((share) => ({ userId: share.userId, percent: share.percent })), claimedBy: null, ownerNobody: false, ownerPot: null };
}

// ── The owner's four answers ─────────────────────────────────────────────────

export type OwnerOutcome = "first" | "second" | "half" | "nobody";

/** What a person's share of a sale is after an agreement: the rule's own arithmetic. Pure. */
export function shareAfter(input: { netMills: number; userId: number; outcome: "agreed"; first: number; second: number | null; statement: "mine" | "share" | null }): number {
  const { netMills: net, userId } = input;
  if (input.statement === "share" && input.second !== null) return halvesOf(net, input.first, input.second).find((half) => half.userId === userId)?.mills ?? 0;
  return userId === input.first ? net : 0;
}

/**
 * What a settled sale gives a person in every later draft and version (review R2-a): the owner's active decision over
 * every person (their share by it, 0 when they have none; «никому» and a pot give no person anything), else an
 * agreement over its two parties (`shareAfter`'s arithmetic, the one `settleReport` wrote). Null — not settled for
 * this person: their words count as before. Contesting it again is a new claim, never a side effect of a hand-in.
 * `userIds` — the person's logins. Pure.
 */
export function settledShareOf(input: {
  netMills: number;
  userIds: ReadonlySet<number>;
  decision: Pick<DecisionView, "kind" | "shares"> | null;
  agreed: ReadonlyArray<{ claimantUserId: number | null; sideUserId: number | null; statement: "mine" | "share" | null }>;
}): { amountMills: number; settled: "owner" | "agreed" } | null {
  if (input.decision !== null && input.decision.kind !== "off_platform") {
    if (input.decision.kind !== "split") return { amountMills: 0, settled: "owner" };
    const shares = splitShares(input.netMills, input.decision.shares.filter((share) => share.percent > 0));
    return { amountMills: shares.filter((share) => input.userIds.has(share.userId)).reduce((sum, share) => sum + share.mills, 0), settled: "owner" };
  }
  for (const claim of input.agreed) {
    if (claim.claimantUserId === null || claim.sideUserId === null) continue;
    const party = input.userIds.has(claim.claimantUserId) ? claim.claimantUserId : input.userIds.has(claim.sideUserId) ? claim.sideUserId : null;
    if (party === null) continue;
    const amountMills = shareAfter({ netMills: input.netMills, userId: party, outcome: "agreed", first: claim.claimantUserId, second: claim.sideUserId, statement: claim.statement });
    return { amountMills, settled: "agreed" };
  }
  return null;
}

/** A version's lines with one sale's line settled at an amount, and the sums made again. Pure. */
export function settledVersion(input: {
  lines: readonly ReportLine[];
  pages: readonly string[];
  offPlatform: ReadonlyArray<{ amountMills: number; state: string; pageLabel?: string | null }>;
  transactionId: number;
  amountMills: number;
  settled: "agreed" | "owner";
  /** Held by a dispute no decision stands on (`holdsPayout`): a line that counts says it is disputed. Absent — not held. */
  held?: boolean;
}): { lines: ReportLine[]; pages: Array<{ pageLabel: string; amountMills: number }>; totalMills: number } {
  const lines = input.lines.map((line) => {
    if (line.transactionId !== input.transactionId) return line;
    // Settled: it counts what the settlement gives, and claims nothing any more; held while a dispute stands open.
    const { claimedMills: _claimed, ...rest } = line;
    return { ...rest, amountMills: input.amountMills, disputed: input.held === true && input.amountMills > 0, settled: input.settled };
  });
  return { lines, ...reportSums(lines, input.pages, input.offPlatform) };
}

/**
 * A report's page sums (shift-handin-rules.ts `pageSums`, the one place a report's numbers are made): the counted lines
 * and, on its page, each «мимо площадки» the owner confirmed. The page of every line the report carries is a page of
 * the report, with 0 where nothing is counted — a sale of «Рядом» on a page the shift did not hold, a disputed «моё»:
 * the ledger checks each line of a version against the version's pages and keeps one with a line of no page as a
 * problem. Pure.
 */
export function reportSums(
  lines: ReadonlyArray<{ pageLabel: string | null; amountMills: number; group?: string }>,
  pages: readonly string[],
  offPlatform: ReadonlyArray<{ amountMills: number; state: string; pageLabel?: string | null }> = [],
) {
  const counted = lines.filter((line) => line.group === "mine" || line.amountMills !== 0);
  const confirmed = offPlatform
    .filter((line) => line.state === "confirmed" && typeof line.pageLabel === "string" && line.pageLabel !== "")
    .map((line) => ({ pageLabel: line.pageLabel!, amountMills: line.amountMills }));
  return pageSums([...counted, ...confirmed], pagesWithLines(pages, lines));
}

/** The pages given and, after them, the page of every line that is not among them yet, in the lines' order. Pure. */
export function pagesWithLines(pages: readonly string[], lines: ReadonlyArray<{ pageLabel: string | null }>): string[] {
  const out = [...pages];
  for (const line of lines) if (line.pageLabel !== null && !out.includes(line.pageLabel)) out.push(line.pageLabel);
  return out;
}

// ── Words ────────────────────────────────────────────────────────────────────

const money = (mills: number) => formatUsdFromMills(mills);

/** «PPV», «подписку», «чаевые»: a sale's kind as the object of a sentence. */
export function saleKindAccusative(kind: string): string {
  switch (kind) {
    case "message_purchase": return "PPV";
    case "post_purchase": return "покупку поста";
    case "subscription": return "подписку";
    case "tip":
    case "stream_tip": return "чаевые";
    default: return "продажу";
  }
}

/**
 * The other side's notice of a take: «Макс записывает себе: PPV, фан, $52.00, 19 нояб.» or «Макс записывает
 * пополам с вами: …» (the present tense: Hub knows no gender of a person). `fan` — the fan's name or login, null — not known.
 */
export function claimTitle(input: { claimant: string; statement: "mine" | "share"; kind: string; fan: string | null; netMills: number; day: string }): string {
  const what = [saleKindAccusative(input.kind), input.fan, money(input.netMills), dayWords(input.day)].filter((part): part is string => part !== null && part !== "").join(", ");
  if (input.statement === "share") return `${input.claimant} записывает пополам с вами: ${what}`;
  return `${input.claimant} записывает себе: ${what}`;
}

/**
 * The owner's matter: «Спор о продаже: Катя и Алекс, PPV, $36.00, 11 нояб.»; a side's «Не согласен» to Gengar's decision
 * (`appeal`) is no dispute of two words: «Апелляция на решение Генгара: …».
 */
export function disputeTitle(input: { names: readonly string[]; kind: string; netMills: number; day: string; appeal?: boolean }): string {
  const who = input.names.length === 0 ? "" : `${input.names.join(" и ")}, `;
  const head = input.appeal === true ? "Апелляция на решение Генгара" : "Спор о продаже";
  return `${head}: ${who}${saleKindAccusative(input.kind) === "продажу" ? "продажа" : kindNominative(input.kind)}, ${money(input.netMills)}, ${dayWords(input.day)}`;
}

function kindNominative(kind: string): string {
  switch (kind) {
    case "message_purchase": return "PPV";
    case "post_purchase": return "покупка поста";
    case "subscription": return "подписка";
    case "tip":
    case "stream_tip": return "чаевые";
    default: return "продажа";
  }
}

/** The owner's weekly line: «Ничьи продажи за неделю с 10 нояб. по 16 нояб.: 7 на $212.00». */
export function nobodyWeekTitle(input: { count: number; mills: number; from: string; to: string }): string {
  return `Ничьи продажи за неделю с ${dayWords(input.from)} по ${dayWords(input.to)}: ${input.count} на ${money(input.mills)}`;
}

/** The owner's matter of a report's «мимо площадки»: «Мимо площадки: Алекс, 11 нояб., 2 на $150.00». */
export function offPlatformTitle(input: { person: string; reportDate: string; count: number; mills: number }): string {
  return `Мимо площадки: ${input.person}, ${dayWords(input.reportDate)}, ${input.count === 1 ? money(input.mills) : `${input.count} на ${money(input.mills)}`}`;
}

/**
 * The sides of a disputed sale — ONE computation for the decider's window and the decision (review round 2, N1–N3):
 * everyone who asked (by the question's number, the first first), whoever holds the sale by the rule now, the other side
 * each question named, and whoever's counted report counts it. A button of the window names one of them; the decision
 * gives to that person, never to a place in a list. Pure.
 */
export function disputeSidesOf(input: {
  claims: ReadonlyArray<{ id: number; claimantUserId: number | null; sideUserId: number | null; state: string }>;
  holders: readonly number[];
  counting: readonly number[];
}): number[] {
  const out: number[] = [];
  const add = (id: number | null) => {
    if (id !== null && !out.includes(id)) out.push(id);
  };
  const open = [...input.claims].filter((claim) => claim.state !== "withdrawn").sort((a, b) => a.id - b.id);
  for (const claim of open) add(claim.claimantUserId);
  for (const id of input.holders) add(id);
  for (const claim of open) add(claim.sideUserId);
  for (const id of input.counting) add(id);
  return out;
}

/** One answer of the window, by the people it gives the sale to (percent each); never by a place in a list. */
export interface DisputeAnswer {
  key: string;
  outcome: "give" | "split" | "pot" | "rule" | "nobody";
  shares: Array<{ userId: number; percent: number }>;
}

/**
 * What the decider may answer: each side whole; two sides in halves (of two or three sides, each pair); a sale of the pot
 * — it stays in the pot; a sale the rule gives someone — as the rule has it; «никому». Pure.
 */
export function disputeAnswersOf(input: { sides: readonly number[]; pot: boolean; ruleNamesSomeone: boolean }): DisputeAnswer[] {
  const out: DisputeAnswer[] = input.sides.map((userId) => ({ key: `give:${userId}`, outcome: "give", shares: [{ userId, percent: 100 }] }));
  if (input.sides.length >= 2 && input.sides.length <= 3) {
    for (let a = 0; a < input.sides.length; a += 1) {
      for (let b = a + 1; b < input.sides.length; b += 1) {
        const [low, high] = [input.sides[a]!, input.sides[b]!].sort((x, y) => x - y) as [number, number];
        out.push({ key: `split:${low}:${high}`, outcome: "split", shares: [{ userId: low, percent: 50 }, { userId: high, percent: 50 }] });
      }
    }
  }
  if (input.pot) out.push({ key: "pot", outcome: "pot", shares: [] });
  else if (input.ruleNamesSomeone) out.push({ key: "rule", outcome: "rule", shares: [] });
  out.push({ key: "nobody", outcome: "nobody", shares: [] });
  return out;
}

// ── Live single-chatter suggestion for open nobody (`no_holder`) sales (H8) ─

export interface SoloPageCandidate {
  personId: number;
  code: string;
  displayName: string;
  kind: string;
  role: string;
  state: string;
  leftOn: string | null;
}

export interface SoloPageSuggestion {
  personId: number;
  userId: number;
  code: string;
  name: string;
}

const DAY_MS = 86_400_000;

/**
 * Live owner suggestion for a `no_holder` (`home === 'nobody'`) sale on `saleDay` and `pageId` (H8):
 * among active (not left on or before `saleDay`) chat-team humans (`chatter` / `team_lead`), takes the union of
 * people linked to `pageId` via `person_working_pages` and people with an active schedule slot/swap occurrence on
 * `pageId` on `saleDay` (`slots` keyed by `people.id` in `RuleSlot.personId`).
 * Suggests that person (with their live Hub login, or lowest login if none live) ONLY when the set has exact size 1;
 * returns `null` for 0, >=2, or if the sole person has no Hub login. Pure.
 */
export function suggestSoloPagePerson(input: {
  pageId: number;
  saleDay: string;
  people: readonly SoloPageCandidate[];
  workingPages: ReadonlyArray<{ personId: number; pageId: number }>;
  logins: ReadonlyArray<{ personId: number; userId: number; disabledAt: Date | null; deletedAt: Date | null }>;
  slots: readonly RuleSlot[];
}): SoloPageSuggestion | null {
  const dayStart = Date.parse(`${input.saleDay}T00:00:00+03:00`);
  if (Number.isNaN(dayStart)) return null;
  const dayEnd = dayStart + DAY_MS;

  const workingByPerson = new Map<number, number[]>();
  for (const row of input.workingPages) {
    const list = workingByPerson.get(row.personId);
    if (list === undefined) workingByPerson.set(row.personId, [row.pageId]);
    else if (!list.includes(row.pageId)) list.push(row.pageId);
  }

  const eligible: SoloPageCandidate[] = [];
  for (const person of input.people) {
    if (person.kind !== "human" || (person.role !== "chatter" && person.role !== "team_lead")) continue;
    // Active on saleDay: not left, OR left strictly AFTER saleDay.
    const activeOnDay = person.state === "working" || (person.state === "left" && person.leftOn !== null && person.leftOn > input.saleDay);
    if (!activeOnDay) continue;
    const pages = workingByPerson.get(person.personId) ?? [];
    if (pages.includes(input.pageId)) {
      eligible.push(person);
      continue;
    }
    const runs = slotOccurrencesOf(input.slots, {
      userIds: new Set([person.personId]),
      from: dayStart,
      to: dayEnd,
      pagesOfAll: pages,
    });
    if (runs.some((run) => run.pageId === input.pageId)) eligible.push(person);
  }

  if (eligible.length !== 1) return null;
  const sole = eligible[0]!;
  const personLogins = input.logins
    .filter((login) => login.personId === sole.personId)
    .sort((a, b) => {
      const aLive = a.disabledAt === null && a.deletedAt === null ? 1 : 0;
      const bLive = b.disabledAt === null && b.deletedAt === null ? 1 : 0;
      return bLive - aLive || a.userId - b.userId;
    });
  const login = personLogins[0];
  if (login === undefined) return null;
  return { personId: sole.personId, userId: login.userId, code: sole.code, name: sole.displayName };
}

