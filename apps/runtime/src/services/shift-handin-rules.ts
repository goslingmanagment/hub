import { personNameForms } from "@agency_hub_core/contracts";
import { formatUsdFromMills, millsPercentOf, millsRoundedTo, millsToNumber } from "@agency_hub_core/shared";

import { isTeamHiddenSaleHome, type RuleSlot, type SaleHomeKind, type SaleHomeReason } from "./sale-rule.ts";
import { slotOccurrencesOf } from "./schedule-slots.ts";

/**
 * Отчёт смены (ecosystem plan 2026-11-12, package F): which sales a shift's
 * draft holds and what each line counts, the page sums, the reasons in the
 * owner's words and the post in «Отчётность» — pure, no database
 * (tests/shift-handin-rules.test.ts). shift-handins.ts reads the facts and
 * writes the records.
 *
 * The draft of a shift is computed, never stored:
 *  - «Ваши продажи» (`mine`): every sale whose home by the rule gives the person
 *    a share on this shift (or on no work: the owner's claim); and «долёт» —
 *    a sale of the 7 days before the shift the rule gives to the person, that
 *    came after the switch was on, whose own shift's report was submitted
 *    without it (or that belongs to no shift: a look-in, a claim), and that the
 *    newest version of no other report of the person holds (owner, 2026-11-02:
 *    such a sale goes into today's report, and stays in it);
 *  - «Рядом» (`near`): the other sales the shift held — someone else's, a pot's,
 *    nobody's, waiting, the owner's to decide.
 *  - «Рядом» covers the report's window: the actual shift together with the
 *    schedule slot it ran in (plan §4), on the pages the shift held and the
 *    slot's pages — a sale there nobody held is «ничья»;
 *  - a sale the person adds by hand («Добавить → продажу»: of the last 7 days, on
 *    a page they may open, in no report of theirs) stands under its page marked
 *    «добавлена».
 *  - a sale the person said «не моё» of stays among «Ваши продажи» with the word
 *    until they take it back, whatever the rule made of it since: said by
 *    everyone of its home, the word makes the sale nobody's, and a line set aside
 *    would take the word back out of the rule's inputs — the home would flip at
 *    every hand-in.
 * A line's amount is the person's share by the rule unless the person says
 * otherwise: «не моё» 0, «делим с…» half the net, «моё» on a near or added sale
 * the whole net (on a nobody's sale plainly, the person's word — owner,
 * 2026-11-26; on one the rule or another person's report gives to someone else
 * it is disputed, counting 0, until the other side or the decider settles it;
 * the owner's «никому» is no one's to take). A sale another report of the
 * person already holds counts 0 here. Lines keep exact mills; a page's sum is
 * its lines rounded half up to the cent, the total is the sum of the pages — so
 * the numbers a person sees and the post's lines always add up (the ledger's
 * post reader compares them to the cent). Off-platform money is shown and never
 * summed until the owner confirms it. Money only through money.ts.
 */

export const HANDIN_LOOKBACK_DAYS = 7;

/** A share of a sale's home as the draft reads it. */
export interface DraftShare {
  userId: number;
  /** The work credited (`<userId>:<startedAt>`); null — a person on no work (the owner's claim). */
  workRef: string | null;
  /** That work's shift row; null — none known (a look-in, the claim, or a home computed live). */
  shiftId: number | null;
  mills: number;
}

/** A sale and its home, as the draft reads them. */
export interface DraftSale {
  transactionId: number;
  pageLabel: string;
  platform: string;
  /** Hub's canonical type: message_purchase, post_purchase, tip, stream_tip, subscription. */
  kind: string;
  occurredAt: number;
  netMills: number;
  /** `waitsUntil` (ms): a waiting PPV's last moment for its sender's shift, the rule's own (sale-rule.ts); absent — not waiting. */
  home: { kind: SaleHomeKind; reason: SaleHomeReason; pot: string | null; shares: readonly DraftShare[]; waitsUntil?: number | null };
  /** The bought PPV's sender; null — none. */
  ppvSenderUserId: number | null;
  /** `window` — inside the report's window, its home computed now; `before` — of the days before it, its home as `sale_homes` keeps it. */
  source: "window" | "before";
  /** The shift's own work held it (window sales only). */
  heldByShift: boolean;
  /** On a page of the report's window (the shift's held pages and the slot's) within its hours (window sales only). */
  inReportWindow: boolean;
}

export interface DraftContext {
  shiftId: number;
  /** The shift's work as the rule names it now; null — not found among the works. */
  workRef: string | null;
  /** The person's logins. */
  userIds: ReadonlySet<number>;
  /** When the switch was turned on; null — off (no «долёт»). */
  switchOnAt: number | null;
  /** The person's shifts whose report is submitted. */
  submittedShiftIds: ReadonlySet<number>;
  /** The sales the newest versions of the person's reports hold, and which report (a line that only points at another report holds nothing). */
  reported: ReadonlyMap<number, { handinId: number; shiftId: number; reportDate: string }>;
  /** This shift's report; null — none yet. */
  handinId: number | null;
  /** The sales the person's words in this report say «не моё» of: each stays their own line. */
  notMine?: ReadonlySet<number>;
  /** Pages where this person is the sole active worker on `reportDate`, bounded to that exact 24h Moscow day:
   *  only unclaimed `nobody` sales (`reason !== "owner_nobody"`) inside `[from, to)` show in «Рядом» ($0 until claimed). */
  soloDayWindow?: { pages: ReadonlySet<string>; from: number; to: number };
  /** Unclaimed `nobody` sales whose fan this person has personally messaged on that page in history: shown in «Рядом» ($0 until claimed). */
  messagedNobodyIds?: ReadonlySet<number>;
  /**
   * A page's model (`of`) and the models of the pages this shift holds sales of (`shift`): a «долёт» lands only in a
   * shift of the sale's model (the ledger refuses a line of another model). Absent — not checked.
   */
  models?: { of: (pageLabel: string) => string; shift: ReadonlySet<string> };
}

export type DraftGroup = "mine" | "near";

export interface ClassifiedSale {
  sale: DraftSale;
  group: DraftGroup;
  /** Outside the window, added to this report: «долёт» by the rule, or by the person's own hand (`claimed`). */
  added: boolean;
  /** Added by the person's own hand («Добавить → продажу»): counts only with their «моё». */
  claimed?: boolean;
  /** Another person's handed-in report holds it (a claim on it is disputed). */
  otherReport?: boolean;
  /** The person's share by the rule (mine), else 0 — also on their own line the rule gives them nothing of now (their «не моё» keeps it). */
  shareMills: number;
  /** Whose the rule says it is when it is not the person's (the first share's person); null — nobody's or a pot's. */
  toUserId: number | null;
  /** Another report of the person holds it already: it counts 0 here. */
  alreadyIn: { shiftId: number; reportDate: string } | null;
}

/** Which group a sale is of this shift's draft; null — not of it. Pure. */
export function classifySale(sale: DraftSale, context: DraftContext): ClassifiedSale | null {
  const own = sale.home.shares.find((share) => context.userIds.has(share.userId)) ?? null;
  const other = sale.home.shares.find((share) => !context.userIds.has(share.userId)) ?? null;
  const reported = context.reported.get(sale.transactionId);
  const alreadyIn = reported !== undefined && reported.handinId !== context.handinId
    ? { shiftId: reported.shiftId, reportDate: reported.reportDate }
    : null;
  const mine = (added: boolean): ClassifiedSale => ({ sale, group: "mine", added, shareMills: own!.mills, toUserId: null, alreadyIn });
  const ownThisShift = own !== null
    && (own.shiftId === context.shiftId || (context.workRef !== null && own.workRef === context.workRef) || (sale.source === "window" && own.workRef === null));
  if (ownThisShift) return mine(false);
  if (own !== null) {
    // The person's on another work of theirs: «долёт» after the switch, when that work's own report will not hold it —
    // a look-in or a claim (no shift row), or a shift handed in without it — and no other report of the person holds
    // it. This report's own «долёт» stays its line in every later draft: a hand-in again, a decision cancelled.
    if (context.switchOnAt === null || sale.occurredAt < context.switchOnAt) return null;
    if (own.shiftId !== null && !context.submittedShiftIds.has(own.shiftId)) return null;
    if (alreadyIn !== null) return null;
    // Only into a shift of the sale's model: another model's shift never takes it (it waits for one of its model).
    if (context.models !== undefined && !context.models.shift.has(context.models.of(sale.pageLabel))) return null;
    return mine(true);
  }
  // The person said «не моё» of it in this report: it stays their own line with the word, counting nothing, whatever the
  // rule made of the sale since — often by that very word (everyone of its home said it: nobody's). As a sale nearby,
  // or as no line at all, the word would leave the rule's inputs and the home would flip back at the next hand-in.
  if (context.notMine?.has(sale.transactionId) === true) {
    return { sale, group: "mine", added: sale.source !== "window", shareMills: 0, toUserId: other?.userId ?? null, alreadyIn };
  }
  // Nobody's sales are hidden from chatters and team leads (H8): never shown in «Рядом» (own «не моё» lines stay above),
  // except (1) when this report's own current version already holds the sale (e.g. the person said «не моё» making it
  // `nobody` and just cleared the word back to null before re-submitting), or (2) on a solo page where this person is
  // the sole active worker on the report day (unless the owner already closed it as `owner_nobody`): shown at $0 so the
  // chatter can claim their own sales from the 24h day, staying `nobody` if left unticked.
  const heldByThisReport = reported !== undefined && reported.handinId === context.handinId;
  const soloDayNobody = context.soloDayWindow !== undefined
    && isTeamHiddenSaleHome(sale.home.kind)
    && sale.home.reason !== "owner_nobody"
    && context.soloDayWindow.pages.has(sale.pageLabel)
    && sale.occurredAt >= context.soloDayWindow.from
    && sale.occurredAt < context.soloDayWindow.to;
  const messagedNobody = sale.home.kind === "nobody"
    && sale.home.reason !== "owner_nobody"
    && alreadyIn === null
    && context.messagedNobodyIds?.has(sale.transactionId) === true;
  if (isTeamHiddenSaleHome(sale.home.kind) && !heldByThisReport && !soloDayNobody && !messagedNobody) return null;
  if ((sale.source === "window" && (sale.heldByShift || sale.inReportWindow || soloDayNobody)) || (messagedNobody && sale.inReportWindow)) {
    return { sale, group: "near", added: false, shareMills: 0, toUserId: other?.userId ?? null, alreadyIn };
  }
  return null;
}

/**
 * A sale the person added by hand («Добавить → продажу») as a line of the draft. When the rule's home already gives the
 * person a share — the other side agreed, the owner decided (package G) — that share is what it counts. Pure.
 */
export function claimedSale(sale: DraftSale, context: Pick<DraftContext, "userIds" | "reported" | "handinId">, otherReport: boolean): ClassifiedSale {
  const other = sale.home.shares.find((share) => !context.userIds.has(share.userId)) ?? null;
  const own = sale.home.shares.filter((share) => context.userIds.has(share.userId)).reduce((sum, share) => sum + share.mills, 0);
  const reported = context.reported.get(sale.transactionId);
  const alreadyIn = reported !== undefined && reported.handinId !== context.handinId ? { shiftId: reported.shiftId, reportDate: reported.reportDate } : null;
  return { sale, group: "mine", added: true, claimed: true, otherReport, shareMills: own, toUserId: other?.userId ?? null, alreadyIn };
}

/**
 * The report's window by the person's schedule: the slot occurrences that ran together with the shift, joined with
 * it — from the earlier start to the later end — and their pages (null: every page of the person). Null — no slot
 * ran with it. `slots` name the person by login (`personId`), as the rule reads them. `pagesOfAll` — the person's
 * working pages, which a line of every page stands for: given, such a line runs page by page, each cut by that page's
 * swap `off` (as the rule's `slotRuns`); not given, it stays a line of every page. Pure.
 */
export function slotWindowOf(
  slots: readonly RuleSlot[],
  input: { userIds: ReadonlySet<number>; startedAt: number; endedAt: number; pagesOfAll?: readonly number[] },
): { from: number; to: number; pageIds: Array<number | null> } | null {
  // The runs of the person's lines that overlap the shift (schedule-slots.ts: a swap's `off` takes its own hours out of
  // the person's lines of its page, a `cover` runs as a line of its own), each on its page.
  const runs = slotOccurrencesOf(slots, { userIds: input.userIds, from: input.startedAt, to: input.endedAt, pagesOfAll: input.pagesOfAll });
  if (runs.length === 0) return null;
  return {
    from: Math.min(...runs.map((run) => run.start)),
    to: Math.max(...runs.map((run) => run.end)),
    pageIds: [...new Set(runs.map((run) => run.pageId))],
  };
}

export type Statement = "mine" | "not_mine" | "share" | "give" | "pot";

/**
 * The statements a person may make of a line of a group: of «Ваши продажи» «не моё», «делим с…» and, on the board,
 * «отдал коллеге» (`give`) and «в общак» (`pot`) — one's own sale only; of «Рядом» «моё» (on the board also «пополам с»
 * the sale's holder, a question like «моё»).
 */
export function statementAllowed(group: DraftGroup, statement: Statement): boolean {
  return group === "mine"
    ? statement === "not_mine" || statement === "share" || statement === "give" || statement === "pot"
    : statement === "mine" || statement === "share";
}

/**
 * What a line counts and whether it is disputed. «Моё» on a near or an added sale counts the whole net plainly when the
 * rule gives it to nobody (not the owner's «никому») and no other person's report holds it: the person's word, counted
 * at once, nobody asked (owner, 2026-11-26: «пусть пацаны решают»). Else it is disputed: it counts NOTHING until it is
 * settled (the other side's answer, an agreement, the owner's decision; review R2b-2) — the rule's owner, or the
 * colleague whose report holds it, keeps their share meanwhile, so the sale is never paid to both — and the line says
 * what it claims (`claimedMills`). Pure.
 */
export function lineAmount(input: {
  group: DraftGroup;
  netMills: number;
  shareMills: number;
  homeKind: SaleHomeKind;
  /** The rule's reason: a nobody's sale the owner decided «никому» (`owner_nobody`) is no one's to take by a word. */
  homeReason: SaleHomeReason;
  statement: Statement | null;
  alreadyIn: boolean;
  /** Added by the person's own hand: counts only with «моё». */
  claimed?: boolean;
  /** Another person's handed-in report holds it. */
  otherReport?: boolean;
}): { amountMills: number; disputed: boolean; claimedMills?: number } {
  if (input.alreadyIn) return { amountMills: 0, disputed: false };
  if (input.group === "mine" && input.claimed !== true) {
    // Given to a colleague or to the pot: the person's no more, at once (R-board §3).
    if (input.statement === "not_mine" || input.statement === "give" || input.statement === "pot") return { amountMills: 0, disputed: false };
    // «Пополам» halves the person's own share by the rule (all of a sale they hold whole; never more than they hold).
    if (input.statement === "share") return { amountMills: millsToNumber(millsPercentOf(input.shareMills, 50)), disputed: false };
    return { amountMills: input.shareMills, disputed: false };
  }
  // «Пополам с …» on someone else's sale: a question, counted nowhere until it is settled, claiming the half.
  if (input.statement === "share") return { amountMills: 0, disputed: true, claimedMills: millsToNumber(millsPercentOf(input.netMills, 50)) };
  if (input.statement !== "mine") return { amountMills: 0, disputed: false };
  // The rule's home already gives the person a share of a sale they added (agreed, decided): that share, settled.
  if (input.claimed === true && input.shareMills > 0) return { amountMills: input.shareMills, disputed: false };
  // A nobody's sale no other report holds: the person's word counts it whole, at once. Anyone else's — the rule's
  // holder, a colleague whose report holds it, the pot, a junction — waits, counting 0, until settled.
  const plain = input.homeKind === "nobody" && input.homeReason !== "owner_nobody" && input.otherReport !== true;
  return plain ? { amountMills: input.netMills, disputed: false } : { amountMills: 0, disputed: true, claimedMills: input.netMills };
}

/**
 * The page sums of the lines, in the order of `pages` (the shift's pages first), and the total — the one place every
 * number of a report is made: a page's sum is the exact mills of its lines rounded half up to the whole cent, the
 * total is the sum of the page sums. The draft, the version, the post, the ledger's feed and «Мои смены» all read
 * this result, so what a person sees adds up and the post's page lines equal its «Общий доход» to the cent. Pure.
 */
export function pageSums(
  lines: ReadonlyArray<{ pageLabel: string | null; amountMills: number }>,
  pages: readonly string[],
): { pages: Array<{ pageLabel: string; amountMills: number }>; totalMills: number } {
  const order = [...pages];
  const sums = new Map<string, number>(pages.map((page) => [page, 0]));
  for (const line of lines) {
    if (line.pageLabel === null) continue;
    if (!sums.has(line.pageLabel)) {
      sums.set(line.pageLabel, 0);
      order.push(line.pageLabel);
    }
    sums.set(line.pageLabel, sums.get(line.pageLabel)! + line.amountMills);
  }
  const out = order.map((pageLabel) => ({ pageLabel, amountMills: millsToNumber(millsRoundedTo(sums.get(pageLabel)!, "cent")) }));
  return { pages: out, totalMills: out.reduce((total, page) => total + page.amountMills, 0) };
}

// ── Words ────────────────────────────────────────────────────────────────────

/**
 * Why a sale's home is what it is, in plain words, from the side of the person
 * reading their draft: «ваш PPV», «PPV отправил Максим», «идёт слот Вани»,
 * «общак: чаевые под постом». `nameOf` — a person's name by login.
 */
export function reasonWords(input: {
  group: DraftGroup;
  added: boolean;
  /** Added by the person's own hand. */
  claimed?: boolean;
  reason: SaleHomeReason;
  homeKind: SaleHomeKind;
  toName: string | null;
  senderName: string | null;
  /** True when a `waiting` PPV was sent by the reader themself. */
  isOwnWaiting?: boolean;
  /** Deadline for a `waiting` PPV's sender to have their next shift; shown when provided. */
  waitsUntil?: Date | null;
  alreadyIn: { reportDate: string } | null;
}): string {
  if (input.alreadyIn !== null) return `уже в отчёте смены ${dayWords(input.alreadyIn.reportDate)}`;
  if (input.claimed === true) {
    if (input.homeKind === "nobody") return "по правилу ничья";
    return input.toName !== null ? `по правилу ${input.toName}` : "по правилу не ваша";
  }
  if (input.group === "mine") {
    if (input.reason === "owner_claim" || input.reason === "owner_split") return "отдано владельцем";
    if (input.added) return "долёт: по правилу ваша, в отчёт своей смены не вошла";
    switch (input.reason) {
      case "ppv_sender": return "ваш PPV";
      case "ppv_sender_other_page": return "ваш PPV с другой страницы";
      case "ppv_sender_next_shift": return "ваш PPV, куплен до этой смены";
      case "ppv_sender_left": return "PPV ушедшего из команды: смене, в которую купили";
      case "holder": return "страницу держала ваша смена";
      case "last_writer": return "держали несколько смен, последними фану писали вы";
      case "slot_owner": return "стык смен: шёл ваш слот";
      case "look_in_last_writer": return "заход: последними фану писали вы";
      case "marks": return "по меткам чаттеров";
      case "agreed": return "по согласию второй стороны";
      default: return "ваша по правилу";
    }
  }
  const who = input.toName ?? "коллеге";
  if (input.reason === "owner_nobody") return "владелец решил: никому";
  if (input.reason === "owner_pot") return "владелец решил: в общак";
  if (input.reason === "agreed" && input.homeKind === "nobody") return "ничья: все сказали «не моё»";
  switch (input.homeKind) {
    case "pot":
      return input.reason === "campaign" ? "общак: Campaign OnlyFans" : "общак: чаевые под постом";
    case "waiting": {
      const until = input.waitsUntil != null ? ` (до ${DAY_MONTH.format(input.waitsUntil)}, ${CLOCK.format(input.waitsUntil)})` : "";
      if (input.isOwnWaiting === true) return `ваш PPV, уйдёт в вашу следующую смену${until}`;
      // Names carry no gender: «PPV от Олега, уйдёт в следующую смену Олега».
      const sender = input.senderName === null ? null : personNameForms(input.senderName).gen;
      return `${sender === null ? "PPV коллеги, уйдёт в следующую смену отправителя" : `PPV от ${sender}, уйдёт в следующую смену ${sender}`}${until}`;
    }
    case "decide":
      return input.reason === "marks_disagree" ? "метки чаттеров не сходятся: решит владелец" : "стык смен, фану никто из них не писал: решит владелец";
    case "nobody":
      return input.reason === "ppv_sender_no_shift" ? "ничья: у отправителя PPV не было смены 7 дней" : "ничья: страницу никто не держал";
    case "before_rule":
      return "продажа до правила";
    case "unknown":
      return input.reason === "authors_pending" ? "Проверяем: автор уточняется" : "факты неполны: правило не решило";
    default:
      break;
  }
  switch (input.reason) {
    case "ppv_sender":
    case "ppv_sender_other_page":
    case "ppv_sender_next_shift":
      return `PPV отправил ${who}`;
    case "ppv_sender_left": return `PPV ушедшего из команды: смене ${who}`;
    case "last_writer": return `последним фану писал ${who}`;
    case "slot_owner": return `идёт слот ${who}`;
    case "look_in_last_writer": return `заход ${who}: последним фану писал он`;
    case "owner_claim": return `ничья, отдана владельцем: ${who}`;
    case "owner_split": return `раздел владельца: ${who}`;
    case "marks": return `по меткам чаттеров: ${who}`;
    case "agreed": return `по согласию: ${who}`;
    default: return `по правилу: ${who}`;
  }
}

const MSK = "Europe/Moscow";
const DAY_MONTH = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: MSK });
const CLOCK = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: MSK });

/** «11 нояб.» of a YYYY-MM-DD. */
export function dayWords(day: string): string {
  return DAY_MONTH.format(new Date(`${day}T12:00:00+03:00`));
}

/** «11 нояб., 18:14–02:36»: a shift by Moscow time. */
export function shiftWords(startedAt: Date, endedAt: Date): string {
  return `${DAY_MONTH.format(startedAt)}, ${CLOCK.format(startedAt)}–${CLOCK.format(endedAt)}`;
}

/** The matter of a shift not handed in: «Сдайте смену 11 нояб., 18:14–02:36». */
export function missingTitle(startedAt: Date, endedAt: Date): string {
  return `Сдайте смену ${shiftWords(startedAt, endedAt)}`;
}

// ── The comment for the next shift, per model ───────────────────────────────

/** A report's comments (0432): the general one and each model's own, by model slug. */
export interface ReportComments {
  comment: string;
  modelComments: Readonly<Record<string, string>>;
}

/**
 * The comment of model `modelSlug` in a report: the model's own when it is written — an empty one too, an explicit
 * «nothing for this model» — else the general one. Every report written before per-model comments, and every write that
 * names no model, is the general one for every model. Pure.
 */
export function modelComment(report: ReportComments, modelSlug: string): string {
  return Object.hasOwn(report.modelComments, modelSlug) ? report.modelComments[modelSlug]! : report.comment;
}

/**
 * How long «От прошлой смены» is said, on the board and on «Сегодня»: a day from the end of the shift that wrote it. In
 * a day every shift of the page has read it once; a page whose shifts leave no comment showed the last one for days.
 */
export const HANDOVER_MS = 24 * 3_600_000;

/**
 * A report's comments as one text, for a reader of one text (the ledger's feed, «От прошлой смены»): the general one
 * when no model of `models` has its own; the one text when every model's comment (`modelComment`) is the same; else each
 * model's comment that is not empty as `format.line(name, text)`, joined by `format.separator`. Pure.
 */
export function commentText(
  report: ReportComments,
  models: ReadonlyArray<{ slug: string; name: string }>,
  format: { line: (name: string, text: string) => string; separator: string },
): string {
  if (!models.some((model) => Object.hasOwn(report.modelComments, model.slug))) return report.comment;
  const texts = models.map((model) => ({ name: model.name, text: modelComment(report, model.slug).trim() }));
  if (texts.every((one) => one.text === texts[0]!.text)) return texts[0]!.text;
  return texts.filter((one) => one.text !== "").map((one) => format.line(one.name, one.text)).join(format.separator);
}

// ── The post in «Отчётность» ────────────────────────────────────────────────

export interface PostPage {
  pageLabel: string;
  platform: string;
  modelSlug: string;
  modelName: string;
  amountMills: number;
}

export interface PostLine {
  pageLabel: string | null;
  platform: string;
  kind: string;
  amountMills: number;
  /** What a disputed «моё» claims while it counts nothing; null — not disputed. */
  claimedMills?: number | null;
  fan: { name: string | null; username: string | null; fanRef: string | null };
  note: string | null;
}

/** The words of a sale kind in the team's posts. */
function postKind(kind: string): string {
  switch (kind) {
    case "message_purchase":
    case "post_purchase":
      return "ppv";
    case "subscription":
      return "sub";
    case "tip":
    case "stream_tip":
      return "tip";
    default:
      return kind;
  }
}

function fanLink(platform: string, fan: PostLine["fan"]): string {
  const username = fan.username?.trim() ?? "";
  if (username !== "") return platform === "onlyfans" ? `https://onlyfans.com/${username}` : `https://fansly.com/${username}/posts`;
  return fan.name?.trim() || "фан";
}

const money = (mills: number) => formatUsdFromMills(mills);

/** «11.11.2026» of a YYYY-MM-DD. */
function postDate(day: string): string {
  const [year, month, date] = day.split("-");
  return `${date}.${month}.${year}`;
}

/**
 * The report as today's post in «Отчётность», one text per model (a shift on two models' pages is two posts, as
 * the team posts them): the date, the person's #tag, the accounts with their sums, the total, the sales by fan
 * with links and notes, the model's comment (`modelComment`). Off-platform money goes to the comment of the first post, said to wait for
 * the owner, never into the sums; a disputed «моё» goes to its model's comment, «спорно, ждёт решения», never into the
 * sums or the sales either (review R2b-2). The ledger's post reader reads it as it reads the posts written by hand. Pure.
 */
export function postTexts(input: {
  reportDate: string;
  tag: string;
  pages: readonly PostPage[];
  lines: readonly PostLine[];
  comment: string;
  /** Each model's own comment (0432): a model's post carries its own, else the general `comment`. */
  modelComments: Readonly<Record<string, string>>;
  /** A confirmed one is already in its page's sum (package G); a pending one is said to wait. */
  offPlatform: ReadonlyArray<{ amountMills: number; fromWhom: string; whatFor: string; state?: string; pageLabel?: string | null }>;
  /**
   * The version's number: the post's last line «Отчёт № N» (the board's prototype). The ledger's post reader stops at
   * «Основные продажи» and «Комментарий» (ledger internal/reports/postparse.go): nothing after them is money.
   */
  number?: number;
}): Array<{ modelSlug: string; modelName: string; text: string }> {
  const models: Array<{ slug: string; name: string }> = [];
  for (const page of input.pages) {
    if (!models.some((model) => model.slug === page.modelSlug)) models.push({ slug: page.modelSlug, name: page.modelName });
  }
  const modelOfPage = new Map(input.pages.map((page) => [page.pageLabel, page.modelSlug]));
  return models.map((model, index) => {
    const pages = input.pages.filter((page) => page.modelSlug === model.slug);
    const out: string[] = [`🗓 Дата: ${postDate(input.reportDate)}`, `👤 Чаттер: ${input.tag}`, "", "📌 Аккаунты:"];
    for (const platform of ["fansly", "onlyfans"]) {
      const ofPlatform = pages.filter((page) => page.platform === platform);
      if (ofPlatform.length === 0) continue;
      out.push(platform === "onlyfans" ? "OF" : "Fansly");
      for (const page of ofPlatform) out.push(`• ${page.pageLabel} - ${money(page.amountMills)}`);
    }
    for (const page of pages.filter((one) => one.platform !== "fansly" && one.platform !== "onlyfans")) {
      out.push(`• ${page.pageLabel} - ${money(page.amountMills)}`);
    }
    const total = pages.reduce((sum, page) => sum + page.amountMills, 0);
    out.push("", `💰Общий доход: ${money(total)}`, "", "📈 Основные продажи:");
    // By fan: the sales that count, the larger first; a fan with a note though nothing counts.
    type FanSum = { platform: string; fan: PostLine["fan"]; kinds: Map<string, { count: number; mills: number }>; mills: number; notes: string[] };
    const byFan = new Map<string, FanSum>();
    const claims: string[] = [];
    for (const line of input.lines) {
      if (line.pageLabel === null || modelOfPage.get(line.pageLabel) !== model.slug) continue;
      if ((line.claimedMills ?? 0) > 0) {
        claims.push(`Спорно, ждёт решения: ${money(line.claimedMills!)} (${line.pageLabel}, ${fanLink(line.platform, line.fan)})${line.note ? `. ${line.note.trim()}` : ""}`);
        continue;
      }
      if (line.amountMills <= 0 && (line.note === null || line.note.trim() === "")) continue;
      const key = `${line.platform}:${line.fan.fanRef ?? line.fan.username ?? line.fan.name ?? "?"}`;
      const fan: FanSum = byFan.get(key) ?? { platform: line.platform, fan: line.fan, kinds: new Map(), mills: 0, notes: [] };
      if (line.amountMills > 0) {
        const kind = postKind(line.kind);
        const known = fan.kinds.get(kind) ?? { count: 0, mills: 0 };
        fan.kinds.set(kind, { count: known.count + 1, mills: known.mills + line.amountMills });
        fan.mills += line.amountMills;
      }
      const note = line.note?.trim() ?? "";
      if (note !== "" && !fan.notes.includes(note)) fan.notes.push(note);
      byFan.set(key, fan);
    }
    const fans = [...byFan.values()].sort((a, b) => b.mills - a.mills);
    for (const fan of fans) {
      const kinds = [...fan.kinds.entries()].map(([kind, sum]) => `${kind}${sum.count > 1 ? ` x${sum.count}` : ""} ${money(millsToNumber(millsRoundedTo(sum.mills, "cent")))}`).join(" · ");
      const notes = fan.notes.join(". ");
      out.push(`${fanLink(fan.platform, fan.fan)}${kinds !== "" ? ` - ${kinds}` : ""}${notes !== "" ? `. ${notes}` : ""}`);
    }
    out.push("", "📝 Комментарий:");
    const comment = modelComment(input, model.slug).trim();
    if (comment !== "") out.push(comment);
    out.push(...claims);
    if (index === 0) {
      for (const line of input.offPlatform) {
        out.push(line.state === "confirmed"
          ? `Мимо площадки, подтверждено владельцем${line.pageLabel ? ` (в сумме ${line.pageLabel})` : ""}: ${money(line.amountMills)} от ${line.fromWhom}, ${line.whatFor}`
          : `Мимо площадки, ждёт подтверждения владельца: ${money(line.amountMills)} от ${line.fromWhom}, ${line.whatFor}`);
      }
    }
    if (input.number !== undefined) out.push("", `Отчёт № ${input.number}`);
    return { modelSlug: model.slug, modelName: model.name, text: out.join("\n") };
  });
}
