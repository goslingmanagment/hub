import {
  SHIFT_REPORT_BARE_NOTE_FROM_MILLS,
  SHIFT_REPORT_CHECK_MINUTES,
  personNameForms,
  type PersonNameForms,
  type ShiftReportBoard,
  type ShiftReportCollectionStop,
  type ShiftReportLineBody,
  type ShiftReportOwner,
  type ShiftReportPhase,
  type ShiftReportRow,
} from "@agency_hub_core/contracts";
import { millsPercentOf, millsRoundedTo, millsToNumber } from "@agency_hub_core/shared";
import { formatDay, formatMills, formatSignedMills, formatTimeOfDay, unbreakable } from "@agency_hub_core/ui/format";
import { moscowDayOf, moscowToday } from "@agency_hub_core/ui/moscow";
import { ruPlural } from "@agency_hub_core/ui/plural";

/**
 * The «Отчёт» board's rules of look, read from Hub's `board` (shift-report-board.ts): how a row, its tick, its «чья» and
 * its amount look, what each item of the «Чья продажа» menu does and says, the phase's steps, the formats. Nothing here
 * counts money: every sum and share is Hub's (`amountMills`, `sumMills`, `totals`), shown through Hub's own formats and
 * rounding; every rule is Hub's (`row.rule`, `choices`), only shortened into the board's words. The words of what stands
 * under a row and in the rail are words.ts. No React here.
 */

export type Board = ShiftReportBoard;
export type Row = ShiftReportRow;
type Column = Board["columns"][number];

// ── formats ───────────────────────────────────────────────────────────────────

/** Hub's own rounding to the cent (half up, as a page's sum): a half of $10.01 shows $5.01, as the page says. */
const toCents = (mills: number) => millsToNumber(millsRoundedTo(mills, "cent"));
/** Mills rounded to the cent as Hub shows them: a difference of two shown sums is the difference of these. */
export const roundedToCent = (mills: number) => toCents(mills);
/** `$477.40`, `$1,204.00`. */
export const usd = (mills: number) => formatMills(toCents(mills));
/** Fansly's way: `+$48`, `+$17.60`. */
export const plus = (mills: number) => `+${usd(mills).replace(/\.00$/, "")}`;
/** A card's change of the person's sum: `+$8.00`, `−$24.00`. */
export const signed = (mills: number) => formatSignedMills(toCents(mills));
/** `22:30`, Moscow. */
export const clock = (iso: string) => formatTimeOfDay(iso);
/** `12 нояб.`, Moscow, the day never apart from its month. */
export const day = (iso: string) => unbreakable(formatDay(iso));
/** `28 нояб., 20:17`. */
export const moment = (iso: string) => `${day(iso)}, ${clock(iso)}`;

export const plural = (count: number, one: string, few: string, many: string) => ruPlural(count, one, few, many);
/** `3 продажи`, the number never apart from its word. */
export const salesCount = (count: number) => `${count}\u00a0${plural(count, "продажа", "продажи", "продаж")}`;

/** The first letter up: «моя» → «Моя». */
export const upper = (words: string) => (words === "" ? words : words[0]!.toUpperCase() + words.slice(1));

/** The person's line after a colon, in quotes; the quotes inside it as „…“ (never «…«…»»); nothing for no line. */
export const said = (note: string | null | undefined) => (note && note.trim() !== "" ? `: «${note.trim().replace(/«/g, "„").replace(/»/g, "“")}»` : "");

/** A page alias worth showing as the fan's label (skips bare markers like «+» with no letter or digit). */
export const meaningfulAlias = (alias: string | null | undefined): string | null => {
  const trimmed = alias?.trim() ?? "";
  return trimmed !== "" && /[\p{L}\p{N}]/u.test(trimmed) ? trimmed : null;
};

/** A sale's fan as the board names them: meaningful page alias, else site display name, else username. */
export const fanOf = (row: { fan: { name: string | null; username: string | null; alias?: string | null | undefined } }) =>
  meaningfulAlias(row.fan.alias) ?? row.fan.name ?? row.fan.username ?? "фан без имени";

// ── the shift ─────────────────────────────────────────────────────────────────

/** «12 нояб., 18:00–02:00»; a shift going on: «12 нояб., 18:00–сейчас». */
export function whenOf(shift: { startedAt: string; endedAt: string; ongoing: boolean }): string {
  return `${day(shift.startedAt)}, ${clock(shift.startedAt)}–${shift.ongoing ? "сейчас" : clock(shift.endedAt)}`;
}

/** «Отчёт смены»; someone else's: «Отчёт смены: Лев». */
export const titleOf = (personName: string, own: boolean) => (own ? "Отчёт смены" : `Отчёт смены: ${personName}`);

/** «Не в смене: Mia-1, Mia-5». */
export function offShiftOf(board: Board): string {
  return board.offShift.length === 0 ? "" : `Не в смене: ${board.offShift.map((page) => page.pageLabel).join(", ")}`;
}

/** «Fansly», «OnlyFans». */
export const platformName = (platform: string) => (platform === "fansly" ? "Fansly" : "OnlyFans");

/** The pages by their model, in the board's order; `model` null — one model, no names over its pages. */
export function byModel(columns: readonly Column[]): Array<{ model: string | null; columns: Column[] }> {
  const names = [...new Set(columns.map((column) => column.modelName ?? ""))];
  if (names.length < 2) return [{ model: null, columns: [...columns] }];
  return names.map((name) => ({ model: name === "" ? null : name, columns: columns.filter((column) => (column.modelName ?? "") === name) }));
}

/** «До 18:00: 3 продажи Олега»; with the person's own among them: «До 18:00: 4 продажи: 3 Олега, 1 ваша». */
export function beforeWords(before: Column["before"]): string {
  const whose = before.people.map((one) => one.forms.gen).join(" и ");
  const mine = before.rows.filter((row) => row.owner.kind === "me").length;
  const head = `До ${clock(before.until)}: ${salesCount(before.count)}`;
  if (mine === 0) return `${head}${whose ? ` ${whose}` : ""}`;
  const yours = `${mine} ${plural(mine, "ваша", "ваши", "ваших")}`;
  if (mine === before.count) return `${head}, ${mine === 1 ? "ваша" : "все ваши"}`;
  return `${head}: ${before.count - mine}${whose ? ` ${whose}` : " чужих"}, ${yours}`;
}

/** The person's other shift that waits for them (`board.otherShifts`). */
export type OtherShift = NonNullable<Board["otherShifts"]>[number];

/**
 * Its line above the pages: «Не сдана ваша смена 19 нояб., 08:00–11:02: 1 продажа, $40.00. В этот отчёт она не
 * входит», «Смена … ждёт вашего «Подтверждаю»», «Идёт ваша смена с 13:24».
 */
export function otherShiftWords(one: OtherShift): string {
  if (one.ongoing) return `Идёт ваша смена с ${clock(one.startedAt)}`;
  const when = `${day(one.startedAt)}, ${clock(one.startedAt)}–${clock(one.endedAt)}`;
  if (one.phase === "confirm") return `Смена ${when} ждёт вашего «Подтверждаю»`;
  const sales = one.count === 0 ? "продаж в ней нет" : `${salesCount(one.count)}, ${usd(one.mills)}. В этот отчёт ${one.count === 1 ? "она не входит" : "они не входят"}`;
  return `Не сдана ваша смена ${when}: ${sales}`;
}

/** «Сбор по lora-1 стоит с 18:06: нужен вход владельца»; since another day, with its date. */
export function collectionStopWords(stop: ShiftReportCollectionStop): string {
  const since = moscowDayOf(stop.since) === moscowToday() ? clock(stop.since) : moment(stop.since);
  if (stop.reason === "other") return `Сбор по ${stop.pageLabel} остановлен с ${since}`;
  return `Сбор по ${stop.pageLabel} стоит с ${since}: ${stop.reason === "login" ? "нужен вход владельца" : "Fansly не отвечает"}`;
}

export type StepState = "done" | "now" | "next";
/** The header's quiet steps: «Черновик · Проверка · Подтвердите · Учтён» (no «Правка» any more: a counted report is closed). */
export function stepsOf(phase: ShiftReportPhase): Array<{ label: string; state: StepState }> {
  const at = phase === "draft" ? 0 : phase === "checking" ? 1 : phase === "confirm" ? 2 : 3;
  return ["Черновик", "Проверка", "Подтвердите", "Учтён"]
    .map((label, index) => ({ label, state: index < at ? "done" : index === at ? "now" : "next" }));
}

/** The check's own clock: «0:42» since the hand-in and how far into Hub's ten minutes (0…1). */
export function checkClock(madeAt: string, nowMs: number): { elapsed: string; limit: string; part: number } {
  const seconds = Math.max(0, Math.floor((nowMs - Date.parse(madeAt)) / 1000));
  const limit = SHIFT_REPORT_CHECK_MINUTES * 60;
  const shown = Math.min(seconds, limit);
  return { elapsed: `${Math.floor(shown / 60)}:${String(shown % 60).padStart(2, "0")}`, limit: `${SHIFT_REPORT_CHECK_MINUTES}:00`, part: shown / limit };
}

export const allRows = (board: Board): Row[] => board.columns.flatMap((column) => column.rows);
export const rowByKey = (board: Board, key: string): Row | null =>
  board.columns.flatMap((column) => [...column.rows, ...column.before.rows]).find((row) => row.key === key) ?? null;
export const keyOfTransaction = (transactionId: number) => `t${transactionId}`;

// ── a row ─────────────────────────────────────────────────────────────────────

/** A row Hub does not hold yet («нет в Hub»), not added. */
export const isLost = (row: Row) => row.sighting !== null && !row.sighting.added;
/** A sale after the hand-in, not yet in the report («после сдачи»). */
export const isLateOpen = (row: Row) => row.late && !row.ticked;
/** The person's question waits for the decider, or the colleague said «Не согласен» to it. */
export const askOpen = (row: Row) => row.ask !== null && (row.ask.state === "asked" || row.ask.state === "disputed");
/** A colleague's word on the person's sale waits for them, or is disputed. */
export const incomingOpen = (row: Row) => row.incoming !== null && row.incoming.state !== "settled";
/** A colleague's sale the person wrote to themself, standing: «Отменить» gives it back. */
export const takeStands = (row: Row) => row.ask !== null && row.ask.taken === true && row.ask.state === "silence";
/** A colleague wrote the person's sale to themself and the person has not answered: «Понятно» / «Не согласен». */
export const takenFromMeOpen = (row: Row) =>
  row.incoming !== null && row.incoming.taken === true && row.incoming.state === "settled" && row.incoming.answer === null;
/** A strip under the row says what stands on it, its reason included: line 2 then leaves the reason to it. */
const hasStrip = (row: Row) => askOpen(row) || incomingOpen(row) || takeStands(row) || takenFromMeOpen(row);

/** Ticks and «чья» change only while the report is a draft, never in a preview. */
export const canTick = (board: Board, row: Row, preview: boolean) =>
  row.editable && !preview && board.phase === "draft";
/** The row's «чья» opens its menu: it may change now and Hub offers words for it. */
export const hasMenu = (board: Board, row: Row, preview: boolean) => canTick(board, row, preview) && (row.choices?.length ?? 0) > 0;

/** The tick's look: none (before the shift), x (not in the report yet), mix (waits for an answer), on, off. */
export type TickLook = "none" | "x" | "mix" | "on" | "off";
export function tickLook(row: Row): TickLook {
  if (row.before !== null) return "none";
  if (isLost(row) || isLateOpen(row)) return "x";
  if (askOpen(row) || incomingOpen(row)) return "mix";
  return row.ticked ? "on" : "off";
}

/** Who decides this sale's dispute, and whom the texts name: a team lead by name, else «владелец». */
export const deciderOf = (board: Board, row: Row) => row.decider ?? board.decider;
export function deciderForms(board: Board, row: Row): PersonNameForms | null {
  const decider = deciderOf(board, row);
  return decider.kind === "team_lead" && decider.user !== null ? decider.user.forms : null;
}
/** One's own sale whose «пополам» or «отдать» the decider decides (the colleague hands in the old way). */
export const oldWayOwn = (row: Row) => row.ask?.oldWay === true && (row.rule.owner.kind === "me" || row.rule.owner.kind === "share");

const sameOwner = (a: ShiftReportOwner, b: ShiftReportOwner) => a.kind === b.kind && (a.userId ?? 0) === (b.userId ?? 0);

/** Someone's name forms: the board's colleague, else a plain rule on the name Hub gave. */
export function formsOf(board: Board, userId: number | null, name: string | null): PersonNameForms {
  return board.colleagues.find((one) => one.userId === userId)?.forms ?? personNameForms(name ?? "коллега");
}

/**
 * The «чья» stamp of a row: a head that reads first («60/40», «моя», «отдана Олегу») and a quieter tail («с Севой»; hidden
 * where the list is narrow, kept in `text` and the press's name), the line's mark (Gengar's spark, the owner's lock).
 * `hidden` — one's own sale by the rule, ticked, in a draft: the tick says «моя», the stamp shows on hover and focus.
 * `quiet` — the same on a counted report: a quiet «моя ⌄» stands always (the door to the sale's card). `wait` — what
 * waits (amber), `card` — Gengar's change in «Подтвердите» or his verdict, `final` — the owner's word, `tint` — one's own.
 */
export interface Pill {
  /** The whole words: the head and the tail. */
  text: string;
  head: string;
  tail: string;
  icon: "spark" | "lock" | null;
  tone: "plain" | "tint" | "wait" | "card" | "final" | "quiet";
  hidden: boolean;
  /** The holders in full (three and more): the stamp's hover. */
  title: string | null;
}
const pillOfWords = (head: string, tone: Pill["tone"], more: Partial<Pill> = {}): Pill =>
  ({ head, tail: "", icon: null, tone, hidden: false, title: null, ...more, text: head + (more.tail ?? "") });

/** A decision's line as the board reads it: an owner's decision from before the lines is line 3 (nothing to press on it). */
export function lineOfGame(game: Game): 1 | 2 | 3 | null {
  if (game.line !== null) return game.line as 1 | 2 | 3;
  return game.decisionId !== null && !game.disputed && game.actions.length === 0 ? 3 : null;
}

/** The stamp of a sale a decision holds, from its shares and its line (one's own board, a draft or a counted report). */
function gameStamp(board: Board, row: Row, game: Game): Pill | null {
  // A draft's own word on the row (a mark over the decision) is Hub's `owner`: the stamp says it as before.
  if (game.decisionId === null || (board.phase === "draft" && row.statement !== null)) return null;
  const line = lineOfGame(game);
  const tone: Pill["tone"] = line === 1 ? "tint" : line === 2 ? "card" : line === 3 ? "final" : "plain";
  const icon = line === 2 ? "spark" as const : line === 3 ? "lock" as const : null;
  const mine = myPercentOf(game);
  const others = game.shares.filter((share) => !share.mine && share.percent > 0);
  const named = (share: Game["shares"][number]) => formsOf(board, share.userId, share.name);
  if (mine === 0 && others.length === 1) return pillOfWords(`отдана ${named(others[0]!).dat}`, tone, { icon });
  if (mine === 0) return pillOfWords("чужая", "plain", { title: holdersWords(game) });
  if (others.length === 0) return pillOfWords("моя", tone === "plain" ? "quiet" : tone, { icon });
  if (others.length > 1) return pillOfWords(`ваши ${mine}%`, tone, { icon, title: holdersWords(game) });
  const other = others[0]!;
  return pillOfWords(line === null && mine === 50 ? "пополам" : `${mine}/${other.percent}`, tone, { icon, tail: ` с ${named(other).ins}` });
}
/** «Вы 35%, Сева 35%, Олег 30%». */
const holdersWords = (game: Game) => game.shares.filter((share) => share.percent > 0).map((share) => `${share.mine ? "Вы" : share.name} ${share.percent}%`).join(", ");

export function pillOf(board: Board, row: Row): Pill | null {
  if (row.rule.reason === "authors_pending") return pillOfWords("Проверяем: автор уточняется", "wait");
  if (row.before !== null) return null;
  if (isLost(row)) return pillOfWords("нет в Hub", "wait");
  if (isLateOpen(row)) return pillOfWords("после сдачи", "wait");
  if (row.ask !== null && askOpen(row)) {
    if (row.ask.state === "disputed") return pillOfWords("спор", "wait");
    // To the decider: the pot's, a team lead's sale, a colleague who hands in the old way.
    return pillOfWords(row.ask.to === "owner" || row.ask.oldWay === true ? `ждём ${deciderForms(board, row)?.gen ?? "владельца"}` : "ждём ответа", "wait");
  }
  if (row.incoming !== null && incomingOpen(row)) return pillOfWords(row.incoming.state === "disputed" ? "спор" : "ждёт ответа", "wait");
  if (row.game?.disputed === true) return pillOfWords("спор", "wait");
  const card = board.phase === "confirm" && row.proposal?.kind === "owner_change" && row.proposal.state === "proposed" && row.proposal.superseded !== true;
  // One's own board in a draft or counted: a decision's stamp from its shares and line; the rule's and the marks' from Hub's word.
  const decided = card || row.game === undefined ? null : gameStamp(board, row, row.game);
  if (decided !== null) return decided;
  const owner = row.owner;
  // Names carry no gender: one's own sale given away is «отдана Олегу».
  const text = owner.kind === "user" && row.statement === "give" ? `отдана ${formsOf(board, owner.userId, owner.name).dat}`
    : owner.kind === "user" || owner.kind === "waiting" ? "чужая"
      : owner.words;
  if (card) return pillOfWords(text, "card");
  // «пополам с Севой»: the head and the tail apart, as a decision's stamp.
  const half = owner.kind === "share" && text.startsWith("пополам ") ? { head: "пополам", tail: text.slice("пополам".length) } : null;
  const mine = owner.kind === "me" || owner.kind === "share";
  const quietOwn = owner.kind === "me" && row.ticked && sameOwner(owner, row.rule.owner);
  if (quietOwn && board.phase === "counted" && row.game !== undefined) return pillOfWords(text, "quiet");
  return pillOfWords(half?.head ?? text, mine ? "tint" : "plain", { hidden: quietOwn, ...(half === null ? {} : { tail: half.tail }) });
}

/** Line 2's reason: Hub's words, unless a strip under the row says them (a strip names its reason itself). */
export function reasonOf(board: Board, row: Row): { text: string; tone: "plain" | "wait" | "tint" } | null {
  if (row.reasonWords === "" || (row.before === null && hasStrip(row))) return null;
  if (isLost(row) || isLateOpen(row)) return { text: row.reasonWords, tone: "wait" };
  const card = board.phase === "confirm" && row.proposal?.kind === "owner_change" && row.proposal.state === "proposed" && row.proposal.superseded !== true;
  return { text: row.reasonWords, tone: card ? "tint" : "plain" };
}

/**
 * The amount column: what the row counts for the person when it is a part of the sale (a half, the owner's split) «из»
 * the sale, else the sale; what the fan paid on OnlyFans in the title. Hub's numbers only.
 */
export function amountOf(row: Row): { main: string; sub: string | null; title: string | null } {
  const part = row.amountMills > 0 && row.amountMills < row.netMills;
  const title = row.grossMills === null ? null : `Фан заплатил ${usd(row.grossMills)}, после комиссии ${usd(row.netMills)}`;
  if (part) return { main: plus(row.amountMills), sub: `из ${plus(row.netMills)}`, title };
  return { main: plus(row.netMills), sub: row.grossMills === null ? null : `из ${usd(row.grossMills)}`, title };
}

/** The comment asks for itself: one's own sale from $30 without a comment. */
export const wantsNote = (row: Row) => row.ticked && row.netMills >= SHIFT_REPORT_BARE_NOTE_FROM_MILLS && row.note === null;
/** «Без комментария: N продаж от $30»: the rows it points at, in the board's order. */
export const bareRows = (board: Board) => allRows(board).filter((row) => row.canNote && wantsNote(row));

/** Gengar's comment on a row: the row's own note by the agent, or a card of kind note. */
export function agentNote(row: Row): string | null {
  if (row.note !== null && row.note.by === "agent") return row.note.text;
  if (row.note === null && row.proposal?.kind === "note" && row.proposal.note !== null && row.proposal.state !== "declined") return row.proposal.note;
  return null;
}

/** Gengar's proposals and comments of the check, in the board's order (the rail's line links them). */
export const gengarFoundRows = (board: Board) =>
  allRows(board).filter((row) => (row.proposal?.kind === "owner_change" && row.proposal.state !== "late") || agentNote(row) !== null);

/** The comment a row shows: the person's or someone else's (named), else Gengar's («написал Генгар»); null — none. */
export function noteOf(row: Row): { text: string; by: string | null } | null {
  if (row.note !== null && row.note.by !== "agent") return { text: row.note.text, by: row.note.by === "other" ? row.note.byName : null };
  const agent = agentNote(row);
  return agent === null ? null : { text: agent, by: "написал Генгар" };
}

/** Full tooltip beside the fan's label: shows site name and @login when the board displays a page alias or display name. */
export const rowTitleOf = (row: Row) => {
  const shown = fanOf(row);
  const extra: string[] = [];
  if (row.fan.name !== null && row.fan.name !== shown && row.fan.name !== row.fan.username) extra.push(row.fan.name);
  if (row.fan.username !== null && row.fan.username !== shown) extra.push(`@${row.fan.username}`);
  return `${row.siteWords} ${shown}${extra.length > 0 ? ` ${extra.join(" ")}` : ""}`;
};

// ── «Чья продажа»: the menu ───────────────────────────────────────────────────

/** A word of the menu: `me`, `share:<userId>`, `user:<userId>`, `waiting:<userId>`, `pot`, `nobody`, `decide`. */
export type ChoiceKey = string;

export function keyOfOwner(owner: ShiftReportOwner): ChoiceKey | null {
  switch (owner.kind) {
    case "me": return "me";
    case "share": return owner.userId === null ? null : `share:${owner.userId}`;
    case "user": return owner.userId === null ? null : `user:${owner.userId}`;
    case "waiting": return `waiting:${owner.userId ?? ""}`;
    default: return owner.kind;
  }
}

/** The person's own part of the sale a word gives: all, half, none. Only for what a tick means; never a sum. */
const RANK: Record<string, number> = { me: 2, share: 1 };
const kindOfKey = (key: ChoiceKey | null) => (key === null ? "" : key.split(":")[0]!);
const rankOf = (key: ChoiceKey | null) => RANK[kindOfKey(key)] ?? 0;

export interface Choice {
  key: ChoiceKey;
  owner: ShiftReportOwner;
  /** In a sentence: «моя», «пополам с Севой», «Олега», «общак», «ничья». */
  words: string;
  /** Hub's grey text: «по правилу», «сообщим Олегу», «решит владелец»; empty — none. */
  hint: string;
  /** Who is told of it or decides it (Hub's `asks`); null — it applies as it is. */
  asks: { to: "colleague" | "decider"; forms: PersonNameForms | null; words: string } | null;
  /** Hub's `via: "ask"`: a question about someone else's sale; null — the line's word (`line`). */
  question: { statement: "mine" | "share"; shareWithUserId: number | null } | null;
  /** It goes with one line of why: a question, «Моя» (Hub asks why), a word the decider decides. */
  needsWhy: boolean;
  /** The mark it is when it is not a question. */
  line: Pick<ShiftReportLineBody, "statement" | "shareWithUserId" | "toUserId">;
}

/** The mark a word is: the rule's own word clears the mark. */
function lineOfKey(key: ChoiceKey, ruleKey: ChoiceKey | null): Choice["line"] {
  const [kind, id] = key.split(":");
  const userId = id === undefined || id === "" ? null : Number(id);
  return key === ruleKey ? { statement: null }
    : kind === "me" ? { statement: "mine" }
      : kind === "share" ? { statement: "share", shareWithUserId: userId }
        : kind === "user" ? { statement: "give", toUserId: userId }
          : kind === "pot" ? { statement: "pot" } : { statement: "not_mine" };
}

/** Hub's menu of a row (`row.choices`), in its order; each says how it is written (`via`). */
function choicesOf(row: Row): Choice[] {
  const ruleKey = keyOfOwner(row.rule.owner);
  return (row.choices ?? []).flatMap((one) => {
    const key = keyOfOwner(one.owner);
    if (key === null) return [];
    const line = lineOfKey(key, ruleKey);
    const asks = one.asks === null ? null : { to: one.asks.to, forms: one.asks.user?.forms ?? null, words: one.asks.words };
    const question = one.via === "ask" ? { statement: key === "me" ? "mine" as const : "share" as const, shareWithUserId: key === "me" ? null : one.owner.userId } : null;
    return [{
      key, owner: one.owner, words: one.owner.words, hint: one.hint, asks, question, line,
      needsWhy: question !== null || line.statement === "mine" || (asks?.to === "decider" && key !== ruleKey),
    }];
  });
}

/** The key Hub marks as the row's word now. */
function currentKeyOf(row: Row): ChoiceKey | null {
  const marked = row.choices?.find((one) => one.current === true);
  return keyOfOwner(marked?.owner ?? row.owner);
}

/** The word asked for while the question waits on someone else's sale (the row stays the rule's meanwhile). */
function askedKeyOf(row: Row): ChoiceKey | null {
  return row.ask !== null && askOpen(row) && currentKeyOf(row) === keyOfOwner(row.rule.owner) ? keyOfOwner(row.ask.want) : null;
}

/** The menu's label of a word: «Моя», «Пополам с Севой», a colleague by name («Олег»), «Общак», «Ничья». */
function labelOf(choice: Choice): string {
  const kind = kindOfKey(choice.key);
  if (kind === "user" || kind === "waiting") return choice.owner.name ?? upper(choice.words);
  return upper(choice.words);
}

/** Where the sale stays until the decider answers. */
export function staysOf(board: Board, row: Row): string {
  const rule = row.rule.owner;
  if (rule.kind === "me" || rule.kind === "share") return "ждёт отдельно";
  if (rule.kind === "pot") return "остаётся в общаке";
  if (rule.kind === "user" || rule.kind === "waiting") return `остаётся ${formsOf(board, rule.userId, rule.name).gen}`;
  return "ждёт решения";
}

/** Hub's reason of the rule without the word it starts with («ничья: …» → «…») or the decider it ends with. */
function whyOfRule(row: Row): string {
  const words = row.rule.words.trim();
  const owner = row.rule.owner.words;
  const lead = words.toLowerCase().startsWith(`${owner.toLowerCase()}:`) ? words.slice(owner.length + 1).trim() : words;
  return lead.replace(/:\s*решит [^:]+$/u, "").trim();
}

/** Why the sale is whose the rule says, in full, whose first: the menu's footer over the rule's word. */
function ruleFoot(board: Board, row: Row): string {
  const rule = row.rule.owner;
  const why = whyOfRule(row);
  const tail = why === "" ? "" : `: ${why}`;
  const forms = formsOf(board, rule.userId, rule.name);
  switch (rule.kind) {
    case "me": return `По правилу продажа ваша${tail}.`;
    case "share": return `По правилу продажа пополам с ${forms.ins}${tail}.`;
    case "user": return `По правилу продажа ${forms.gen}${tail}.`;
    case "waiting": {
      // Names carry no gender: «PPV от Олега, поэтому продажа Олега».
      const until = row.rule.waitsUntil;
      return `PPV от ${forms.gen}, поэтому продажа ${forms.gen}. Смены у ${forms.gen} сейчас нет: продажа уйдёт в следующую.`
        + (until === undefined ? "" : ` Если смены не будет до ${moment(until)}, продажа станет ничьей.`);
    }
    default: return `По правилу ${rule.words}${tail}.`;
  }
}

/** What choosing a word does, in full: the menu's footer and the hint of the form of why. */
export function footOf(board: Board, row: Row, choice: Choice): string {
  const hint = choiceEffect(board, row, choice);
  if (choice.asks?.to === "decider" && choice.question !== null) return hint;
  const target = choice.owner;
  const after = target.kind === "me" ? row.netMills : target.kind === "share" ? millsToNumber(millsPercentOf(row.netMills, 50)) : 0;
  const effect = choice.asks?.to === "decider" ? `Вы −${usd(row.amountMills - after)}` : changeWords(row, target, after - row.amountMills);
  return [effect, hint].filter(Boolean).join(". ");
}

export function changeWords(row: Row, target: Row["owner"] | null, delta: number): string {
  const amounts = new Map<string, number>();
  const add = (name: string, value: number) => amounts.set(name, (amounts.get(name) ?? 0) + value);
  add("Вы", delta);
  const partner = (owner: Row["owner"] | null) => owner?.kind === "user" || owner?.kind === "share" || owner?.kind === "waiting" ? owner.name : null;
  const before = partner(row.owner);
  const after = partner(target);
  if (before) add(before, row.amountMills - row.netMills);
  if (after) add(after, row.netMills - row.amountMills - delta);
  return [...amounts].filter(([, value]) => value !== 0).map(([name, value]) => `${name} ${value < 0 ? "−" : "+"}${usd(Math.abs(value))}`).join(" · ");
}

function choiceEffect(board: Board, row: Row, choice: Choice): string {
  if (choice.key === keyOfOwner(row.rule.owner)) return ruleFoot(board, row);
  const kind = kindOfKey(choice.key);
  const decides = `решит ${deciderOf(board, row).words}`;
  if (choice.asks?.to === "colleague") {
    return `Продажа сразу станет ${kind === "me" ? "вашей" : "пополам"}. ${choice.asks.forms?.nom ?? "Коллега"} узнает и может не согласиться.`;
  }
  if (choice.asks !== null && choice.question === null) {
    // One's own sale with a colleague who hands in the old way: the word counts now, the decider decides the colleague's part.
    return `${upper(choice.asks.words || decides)}: ${kind === "share" ? "ваша половина в отчёте сразу" : "продажа сразу уйдёт из отчёта"}.`;
  }
  if (choice.asks !== null) return `${upper(choice.asks.words || decides)}. До ответа продажа ${staysOf(board, row)}.`;
  const forms = formsOf(board, choice.owner.userId, choice.owner.name);
  switch (kind) {
    case "me": return "Продажа станет вашей сразу.";
    case "share": return `Продажа сразу станет пополам, ${forms.nom} увидит.`;
    case "user": return `Продажа сразу станет ${forms.gen}, ${forms.nom} увидит и может отказаться.`;
    case "pot": return `Продажа уйдёт в общак, дальше ${choice.hint || decides}.`;
    default: return row.ticked ? "Продажа уйдёт из отчёта и станет ничьей." : "Продажа станет ничьей.";
  }
}

/** The short consequence beside a word: «по правилу», «сообщим», «решит владелец», «уйдёт из отчёта», «сразу». */
function shortOf(board: Board, row: Row, choice: Choice): string {
  if (choice.key === keyOfOwner(row.rule.owner)) return "по правилу";
  if (choice.asks?.to === "colleague") return "сообщим";
  const decides = `решит ${deciderOf(board, row).words}`;
  if (choice.asks !== null) return decides;
  switch (kindOfKey(choice.key)) {
    case "pot": return choice.hint || decides;
    case "nobody": return row.ticked ? "уйдёт из отчёта" : "";
    case "me": return "сразу";
    default: return "";
  }
}

export interface MenuItem {
  choice: Choice;
  label: string;
  /** Beside the word. */
  short: string;
  /** In the menu's footer, while the word is hovered or focused. */
  foot: string;
}
/** A colleague of the matrix «пополам / отдать»: named once, the second line only when it says something. */
export interface MenuColleague {
  userId: number;
  name: string;
  note: string;
  share: MenuItem | null;
  give: MenuItem | null;
}
export interface OwnerMenu {
  /** «Kai/Berlin, +$26». */
  subject: string;
  items: MenuItem[];
  colleagues: MenuColleague[];
  /** Hub's word of the row now (checked). */
  currentKey: ChoiceKey | null;
  /** The word asked for while its question waits («ждём ответа»). */
  askedKey: ChoiceKey | null;
  /** The footer when nothing is hovered: the current word's, or how to take a question back. */
  foot: string;
}

/**
 * The menu «Чья продажа» of a row, built from Hub's `choices`: the plain words with a short consequence, and the
 * colleagues one may give the sale to as a matrix — each named once, «пополам» and «отдать» in two columns. Pure.
 */
export function ownerMenu(board: Board, row: Row): OwnerMenu {
  const choices = choicesOf(row);
  const ruleKey = keyOfOwner(row.rule.owner);
  const currentKey = currentKeyOf(row);
  const askedKey = askedKeyOf(row);
  const item = (choice: Choice, label = labelOf(choice)): MenuItem => ({
    choice,
    label,
    short: choice.key === askedKey ? "ждём ответа" : shortOf(board, row, choice),
    foot: footOf(board, row, choice),
  });
  // A colleague one may give the sale to (an own sale) has both words in the matrix; else every word is a plain item.
  const givers = new Set(choices.filter((one) => one.key.startsWith("user:") && one.key !== ruleKey).map((one) => one.owner.userId));
  const items: MenuItem[] = [];
  const colleagues = new Map<number, MenuColleague>();
  for (const choice of choices) {
    const kind = kindOfKey(choice.key);
    const userId = choice.owner.userId;
    if ((kind !== "share" && kind !== "user") || userId === null || !givers.has(userId)) {
      items.push(item(choice));
      continue;
    }
    const forms = formsOf(board, userId, choice.owner.name);
    const one = colleagues.get(userId) ?? { userId, name: forms.nom, note: "", share: null, give: null };
    const shown = item(choice, kind === "share" ? `Пополам с ${forms.ins}` : `Отдать ${forms.dat}`);
    if (kind === "share") one.share = shown;
    else one.give = shown;
    colleagues.set(userId, one);
  }
  for (const one of colleagues.values()) {
    // The second line only when it differs from a plain word: the decider's, or the rule's own half.
    const decider = [one.share, one.give].find((shown) => shown !== null && shown.choice.asks?.to === "decider");
    one.note = decider?.short ?? (one.share?.choice.key === ruleKey ? "по правилу" : "");
    // A radio has no words of its own: its footer names it (the rule's own word says it already).
    for (const shown of [one.share, one.give]) if (shown !== null && shown.choice.key !== ruleKey) shown.foot = `${shown.label}. ${shown.foot}`;
  }
  const current = choices.find((one) => one.key === currentKey) ?? null;
  return {
    subject: `${fanOf(row)}, ${plus(row.netMills)}`,
    items,
    colleagues: [...colleagues.values()],
    currentKey,
    askedKey,
    foot: askedKey !== null ? "Вопрос задан. Выберите прежний вариант, чтобы отменить его."
      : current !== null ? footOf(board, row, current) : ruleFoot(board, row),
  };
}

/**
 * What a word chosen in the menu does now: nothing (the row's word already), take the question or the take back (the
 * rule's word while one stands), or the word itself.
 */
export function pickOf(row: Row, choice: Choice): "none" | "unask" | "word" {
  const ruleKey = keyOfOwner(row.rule.owner);
  const asking = row.ask !== null && (row.ask.state === "asked" || row.ask.taken === true);
  // Someone else's sale goes back by taking the question back; one's own by the rule's word (it withdraws the question).
  if (asking && choice.key === ruleKey) return oldWayOwn(row) ? "word" : "unask";
  if (choice.key === currentKeyOf(row) || choice.key === askedKeyOf(row)) return "none";
  return "word";
}

/** The word a tick press means: off — back to the rule, the half to its partner, or nobody; on — the rule's own word, or «моя». */
export function tickChoice(row: Row): Choice | null {
  const all = choicesOf(row);
  const ruleKey = keyOfOwner(row.rule.owner);
  const find = (key: ChoiceKey | null) => all.find((one) => one.key === key) ?? null;
  if (row.ticked) {
    if (rankOf(ruleKey) === 0) return find(ruleKey);
    if (row.owner.kind === "share" && row.owner.userId !== null) return find(`user:${row.owner.userId}`);
    return find("nobody");
  }
  return rankOf(ruleKey) > 0 ? find(ruleKey) : find("me");
}

/** The toast after a word that applies at once. */
export function choiceToast(board: Board, row: Row, choice: Choice): string | null {
  const ruleKey = keyOfOwner(row.rule.owner);
  const kind = kindOfKey(choice.key);
  const decides = `решит ${deciderOf(board, row).words}`;
  if (choice.asks?.to === "decider" && choice.question === null && choice.key !== ruleKey) {
    return kind === "share" ? `Ваша половина в отчёте, вторую ${decides}` : `Убрано из отчёта, дальше ${decides}`;
  }
  const forms = choice.owner.userId === null ? null : formsOf(board, choice.owner.userId, choice.owner.name);
  if (kind === "share" && choice.key !== ruleKey && forms) return `${forms.nom} увидит: продажа пополам`;
  if (row.ticked && rankOf(choice.key) === 0) return `Убрано из отчёта, продажа ${choice.words}`;
  if (kind === "user" && choice.key !== ruleKey && forms) return `Продажа теперь ${forms.gen}`;
  return null;
}

/** The form of why under a row: its question, its button, whether the quick reasons fit, its hint. */
export function whyFormOf(board: Board, row: Row, choice: Choice): { label: string; send: string; reasons: boolean; hint: string } {
  const hint = footOf(board, row, choice);
  if (choice.question === null && choice.asks?.to === "decider") {
    // One's own sale with a colleague who hands in the old way: why, for the decider.
    const forms = formsOf(board, choice.owner.userId, choice.owner.name);
    return { label: kindOfKey(choice.key) === "share" ? `Почему пополам с ${forms.ins}?` : `Почему продажа ${forms.gen}?`, send: "Записать", reasons: false, hint };
  }
  const send = choice.question === null ? "Забрать"
    : choice.asks?.to === "colleague" ? choice.question.statement === "share" ? "Записать пополам" : "Записать себе"
      : `Спросить ${deciderForms(board, row)?.acc ?? "владельца"}`;
  return { label: "Почему продажа ваша?", send, reasons: true, hint };
}

// ── The sale game: a part of one's own share, «Не моя», «В общак», «Спор» ──────

export type Game = NonNullable<Row["game"]>;
export type GameAction = Game["actions"][number];

/** Whether Hub offers this action on the row now. */
export const canGame = (row: Row, action: GameAction) => row.game?.actions.includes(action) === true;
/** The person's own percent of the sale now (every login of theirs). */
export const myPercentOf = (game: Game) => game.shares.filter((share) => share.mine).reduce((sum, share) => sum + share.percent, 0);

/**
 * The chips of «Отдать…»: whole percents of the whole sale the person may give (`mine` is theirs now). Holding all of
 * it: what stays with them and what goes, «70/30», «60/40», «Пополам», «Всю»; holding a part: «10%», a half of it, all of
 * it — never two chips of one number. Pure.
 */
export function giveChips(mine: number): Array<{ label: string; give: number }> {
  if (mine >= 100) return [{ label: "70/30", give: 30 }, { label: "60/40", give: 40 }, { label: "Пополам", give: 50 }, { label: "Всю", give: 100 }];
  const out: Array<{ label: string; give: number }> = [];
  const half = Math.floor(mine / 2);
  if (mine >= 20 && half !== 10) out.push({ label: "10%", give: 10 });
  if (mine >= 4) out.push({ label: `Половину · ${half}%`, give: half });
  if (mine === 3) out.push({ label: "1%", give: 1 }, { label: "2%", give: 2 });
  if (mine === 2) out.push({ label: "1%", give: 1 });
  out.push(mine === 1 ? { label: "1%", give: 1 } : { label: `Все ${mine}%`, give: mine });
  return out;
}

/**
 * The sale's shares after the person gives `delta` whole percents OF THE WHOLE SALE (1…their own) to `toUserId`; null —
 * nothing to give so. Only the person's own share falls and only the colleague's grows (Hub checks the same). Pure.
 */
export function giveTarget(game: Game, toUserId: number, delta: number): { shares: Array<{ userId: number; percent: number }>; delta: number } | null {
  const own = myPercentOf(game);
  if (!Number.isInteger(delta) || delta < 1 || delta > own) return null;
  if (game.shares.some((share) => share.mine && share.userId === toUserId)) return null;
  // The person's own share, all their logins together, kept on one login (two logins of one person are never two shares).
  const keeper = game.shares.find((share) => share.mine)!.userId;
  const next = new Map(game.shares.filter((share) => !share.mine).map((share) => [share.userId, share.percent]));
  if (own - delta > 0) next.set(keeper, own - delta);
  next.set(toUserId, (next.get(toUserId) ?? 0) + delta);
  return { shares: [...next].filter(([, percent]) => percent > 0).map(([userId, percent]) => ({ userId, percent })), delta };
}

/** What the typed «Отдать» says: the whole percent, or why not (in the person's words). Pure. */
export function giveInput(raw: string, mine: number): { n: number | null; error: string | null } {
  const text = raw.trim();
  if (text === "") return { n: null, error: null };
  if (!/^\d+$/.test(text) || Number(text) === 0) return { n: null, error: mine === 1 ? "Можно отдать только 1%" : `Введите целое число от 1 до ${mine}` };
  if (Number(text) > mine) return { n: null, error: `У вас только ${mine}% этой продажи` };
  return { n: Number(text), error: null };
}

/**
 * What each share comes to, in mills, for the live preview: the largest remainder, as Hub splits a decision (the server's
 * own split is what counts). Pure.
 */
export function previewMills(net: number, shares: ReadonlyArray<{ userId: number; percent: number }>): Map<number, number> {
  const size = Math.abs(net);
  const sign = net < 0 ? -1 : 1;
  const parts = shares.map((share) => ({ userId: share.userId, base: Math.floor((size * share.percent) / 100), rest: (size * share.percent) % 100 }));
  let left = size - parts.reduce((sum, part) => sum + part.base, 0);
  for (const part of [...parts].sort((a, b) => b.rest - a.rest || a.userId - b.userId)) {
    if (left <= 0) break;
    part.base += 1;
    left -= 1;
  }
  return new Map(parts.map((part) => [part.userId, sign * part.base]));
}

/**
 * «Всю» and «Пополам» of one's own sale by the rule in a draft are the draft's own words (Hub's «Отдать», «Пополам»): one
 * rule for the hint and the route, the typed 50 and 100 too. Anything else is a move that takes effect at once.
 */
export const isDraftWord = (board: Board, row: Row, delta: number | null) =>
  board.phase === "draft" && row.game !== undefined && row.game.decisionId === null && row.rule.owner.kind === "me" && myPercentOf(row.game) === 100
  && (delta === 50 || delta === 100);

/**
 * Whether a row's «чья» opens something: the draft's menu, or the card of the sale (its shares, the why of a decision,
 * what the person may do). One rule for the stamp's press, Enter and the card's closing when the board changes.
 */
export function hasDoor(board: Board, row: Row, own: boolean, preview: boolean): boolean {
  if (row.before !== null) return false;
  if (hasMenu(board, row, preview)) return true;
  const game = row.game;
  if (!own || preview || game === undefined || (board.phase !== "draft" && board.phase !== "counted")) return false;
  return game.actions.length > 0 || (game.why ?? "").trim() !== "" || game.shares.filter((share) => share.percent > 0).length > 1 || game.disputed || lineOfGame(game) === 3;
}

/** The frame's `state` message: what the collapsed bar shows. */
export function frameState(shiftId: number | null, board: Board | null) {
  return board === null
    ? { t: "state" as const, shiftId, phase: "none" as const, chip: "", count: 0, totalMills: 0, needsMe: false }
    : { t: "state" as const, shiftId, phase: board.phase, chip: board.chip, count: board.totals.count, totalMills: board.totals.nowMills, needsMe: board.needsMe };
}

