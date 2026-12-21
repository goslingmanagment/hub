import type { ShiftReportResponse } from "@agency_hub_core/contracts";
import {
  allRows,
  bareRows,
  changeWords,
  clock,
  day,
  deciderForms,
  deciderOf,
  fanOf,
  gengarFoundRows,
  isLateOpen,
  isLost,
  lineOfGame,
  myPercentOf,
  oldWayOwn,
  plural,
  plus,
  said,
  salesCount,
  staysOf,
  takeStands,
  takenFromMeOpen,
  upper,
  usd,
  type Board,
  type Row,
} from "./model.js";

/**
 * The «Отчёт» board's sentences: what stands under a row (a question, a take, a colleague's word, Gengar's card), what
 * the rail says (Hub's and Gengar's check, what wants a look, the line under the press). Built from Hub's `board` and
 * Hub's words; the parts only draw them. Pure, no React.
 */

/** An icon of a sentence (icons.tsx draws it). */
export type Mark = "clock" | "people" | "plus" | "note" | "spark" | "pen" | "check" | "copy";
type Report = ShiftReportResponse;

// ── under a row ───────────────────────────────────────────────────────────────

/** A press of a strip: take the question back, or answer a colleague's word. */
export type StripAct = "unask" | "understood" | "agree" | "disagree";
export interface Strip {
  key: string;
  mark: Mark;
  /** `wait` — it waits for someone (amber); `calm` — it stands. */
  tone: "wait" | "calm";
  /** Bold, before the text: who wrote what. */
  lead: string | null;
  text: string;
  acts: StripAct[];
}

/** The strips under a row: the person's question or take, the colleague's word on the person's sale. */
export function stripsOf(board: Board, row: Row, can: { own: boolean; editing: boolean }): Strip[] {
  const out: Strip[] = [];
  const decider = deciderOf(board, row).words;
  // A dispute on Gengar's line (Hub's `row.dispute`): he decides it first, by the time he answers.
  const judge = disputeJudgeOf(board, row);
  const asked = row.ask;
  if (asked !== null && asked.state === "asked") {
    const why = upper(row.reasonWords);
    let text: string;
    if (oldWayOwn(row)) {
      // One's own sale with a colleague who hands in the old way: the word counts now, the decider decides the rest.
      const now = row.owner.kind === "share" ? "ваша половина в отчёте сразу" : "продажа ушла из отчёта";
      text = `${why || `Решит ${decider}`}: ${now}.${asked.note.trim() === "" ? "" : ` Вы написали${said(asked.note)}.`}`;
    } else {
      const whom = asked.to === "owner" || asked.oldWay === true ? deciderForms(board, row)?.acc ?? "владельца" : asked.toUser?.forms.acc ?? "коллегу";
      // Hub's reason says why it waits («день Олега уже выплачен, решит владелец»); without one, where the sale stays.
      text = `Вы спросили ${whom}${said(asked.note)}. ${why === "" ? `До ответа продажа ${staysOf(board, row)}` : why}.`;
    }
    out.push({ key: "asked", mark: "clock", tone: "wait", lead: null, text, acts: can.own && can.editing ? ["unask"] : [] });
  }
  // Written to the person at once (a take): the colleague is told and may object; «Отменить» gives it back.
  if (asked !== null && takeStands(row)) {
    const who = asked.toUser?.forms ?? null;
    out.push({
      key: "taken", mark: "people", tone: "calm", lead: null,
      text: `${asked.want.kind === "share" ? `Вы записали продажу пополам с ${who?.ins ?? "коллегой"}` : "Вы записали продажу себе"}${said(asked.note)}. `
        + `${who?.nom ?? "Коллега"} увидит это у себя и может не согласиться.`,
      acts: can.own && can.editing ? ["unask"] : [],
    });
  }
  if (asked !== null && asked.state === "disputed") {
    const who = asked.toUser;
    out.push({
      key: "disputed", mark: "people", tone: "calm", lead: null, acts: [],
      text: who === null ? `${judge}.` : `${who.forms.nom} против. ${judge}, до ответа продажа ${who.forms.gen}.`,
    });
  }
  const claim = row.incoming;
  // A colleague wrote the person's sale to themself (a take): counted as written; «Понятно» or «Не согласен».
  if (claim !== null && takenFromMeOpen(row)) {
    out.push({
      key: "incoming", mark: "people", tone: "wait",
      lead: `${claim.from.forms.nom} ${claim.statement === "share" ? "записывает эту продажу пополам с вами" : "записывает эту продажу себе"}`,
      text: `${claim.note ? said(claim.note) : ""}. Если не согласны, спор решит ${decider}.`,
      acts: claim.canAnswer ? ["understood", "disagree"] : [],
    });
  }
  if (claim !== null && claim.state === "asked") {
    out.push({
      key: "incoming", mark: "people", tone: "wait",
      lead: `${claim.from.forms.nom} ${claim.statement === "share" ? "предлагает делить эту продажу пополам" : "считает эту продажу своей"}`,
      text: `${claim.note ? said(claim.note) : ""}. Пока вы не ответили, она ждёт, остальное учтено.`,
      acts: claim.canAnswer ? ["agree", "disagree"] : [],
    });
  }
  if (claim !== null && claim.state === "disputed") {
    out.push({
      key: "incoming", mark: "people", tone: "calm", lead: null, acts: [],
      text: `Вы не согласны с ${claim.from.forms.ins}. ${judge}, до ответа продажа ваша.`,
    });
  }
  // Amber only where something is to be pressed: a strip that only says what stands is calm.
  return out.map((strip) => (strip.tone === "wait" && strip.acts.length === 0 ? { ...strip, tone: "calm" as const } : strip));
}

/**
 * Who answers the sale's open dispute, as a strip says it: «Спор у Генгара, ответит до 14:30» while it is on his line
 * (Hub's `row.dispute`), else «Спор решит Марта».
 */
export function disputeJudgeOf(board: Board, row: Row): string {
  const open = row.dispute ?? null;
  if (open !== null && open.at === "gengar") return open.until === null ? "Спор у Генгара" : `Спор у Генгара, ответит до ${clock(open.until)}`;
  return `Спор решит ${deciderOf(board, row).words}`;
}

/** A strip's «Не согласен» said as Hub routed it: on Gengar's line until his time (the claim's `arbiterUntil`), else the decider's. */
export function disagreedToastOf(board: Board, row: Row, arbiterUntil: string | null): string {
  return arbiterUntil !== null ? `Спор у Генгара, ответит до ${clock(arbiterUntil)}` : `Спор решит ${deciderOf(board, row).words}`;
}

/** What the card of a sale offers (Hub's `game.actions`), in its order, and what each says. */
export type CardAct = "withdraw" | "give" | "not_mine" | "mine" | "pot" | "take" | "dispute" | "appeal";
export interface CardItem {
  act: CardAct;
  label: string;
  /** Short, beside the label. */
  hint: string;
  /** The footer while it is hovered or focused: its name, then what it does. */
  foot: { lead: string; text: string };
}

/** The names of the other holders of a sale: «Сева», «Сева и Олег». */
const othersOf = (row: Row) => (row.game?.shares ?? []).filter((share) => !share.mine && share.percent > 0).map((share) => share.forms.nom).join(" и ");

/**
 * The card's presses on one's own board (Hub's `game.actions`): «Отменить ход», «Отдать долю…», «Не моя», «В общак»,
 * «Взять в открытую смену…», and the dispute last. A paid day (Hub's, or the ledger's 409 since) leaves only the
 * dispute, «Оспорить у владельца…»; an unpaid one says «Открыть спор…» (owner, 2026-12-02: nobody is sent to the owner
 * for what a move settles). In a draft the menu has its own words: only «Отменить ход» there.
 */
export function cardItemsOf(board: Board, row: Row, view: { dayPaid: boolean }): CardItem[] {
  const game = row.game;
  if (game === undefined) return [];
  const paid = view.dayPaid || game.dayPaid;
  // A draft's row with no words of its own (a decision stands on it): the card holds its presses, as on a counted one.
  const counted = board.phase === "counted" || (board.phase === "draft" && (row.choices?.length ?? 0) === 0);
  // A paid day leaves the dispute alone, never on Gengar's verdict (Hub answers `verdict` there): the board's own guard too.
  const can = (act: CardAct) => game.actions.includes(act) && (!paid || (act === "dispute" && lineOfGame(game) !== 2));
  const others = othersOf(row);
  const owners = game.decisionId !== null && lineOfGame(game) === 3;
  const received = game.decisionId !== null && !game.actions.includes("withdraw");
  const out: CardItem[] = [];
  if (can("withdraw")) {
    out.push({ act: "withdraw", label: "Отменить передачу", hint: "вернётся как было",
      foot: { lead: "Отменить передачу", text: `доли вернутся как были до передачи${others === "" ? "" : `, ${others} увидит сразу`}.` } });
  }
  if (counted && can("give")) {
    out.push({ act: "give", label: "Отдать долю…", hint: "часть или всю",
      foot: { lead: "Отдать долю", text: "часть своей доли или всю: 10%, половину или свой процент. Коллега увидит сразу." } });
  }
  if (counted && can("not_mine")) {
    out.push({ act: "not_mine", label: "Не моя", hint: owners ? "владелец узнает" : "уйдёт из отчёта",
      foot: { lead: "Не моя", text: owners ? "доля, которую отдал владелец, уйдёт из отчёта, владелец узнает о вашем отказе."
        : received ? "доля вернётся тому, кто отдал: продажа уйдёт из вашего отчёта."
          : "продажа сразу уйдёт из этого отчёта. Вернуть её сюда можно только через открытую смену или спор." } });
  }
  if (can("mine")) {
    out.push({ act: "mine", label: "Вернуть себе", hint: "доля снова ваша", foot: { lead: "Вернуть себе", text: "доля, от которой вы отказались, снова в отчёте." } });
  }
  if (counted && can("pot")) {
    const decider = deciderOf(board, row).words;
    out.push({ act: "pot", label: "В общак", hint: `решит ${decider}`, foot: { lead: "В общак", text: `отправит предложение в общак страницы, дальше решит ${decider}.` } });
  }
  if (counted && can("take")) {
    out.push({ act: "take", label: "Взять в открытую смену…", hint: "этот отчёт не изменится",
      foot: { lead: "Взять", text: "откроется ваша открытая смена, там продажу можно добавить. Этот отчёт не изменится." } });
  }
  if (counted && can("dispute")) {
    out.push(paid
      ? { act: "dispute", label: "Оспорить у владельца…", hint: "доли не меняются", foot: { lead: "Оспорить", text: "день выплачен, спор уйдёт владельцу. До его решения выплата и доли не меняются." } }
      : { act: "dispute", label: "Открыть спор…", hint: "доли не меняются", foot: { lead: "Открыть спор", text: "до решения доли не меняются. Ответ появится в строке продажи." } });
  }
  // Gengar's decision, either side of it: to the decider while the day is unpaid (never on a paid one).
  if (can("appeal") && !paid) {
    const decider = deciderOf(board, row);
    out.push({ act: "appeal", label: `Не согласен: ${decider.user === null ? "владельцу" : decider.user.forms.dat}…`, hint: "выплата подождёт",
      foot: { lead: "Не согласен", text: `решение Генгара посмотрит ${decider.words}. До решения выплата по этой продаже ждёт у обоих.` } });
  }
  return out;
}

/** The card's footer when nothing is hovered: where the sale stands and what may change it. */
export function cardRestOf(board: Board, row: Row, view: { dayPaid: boolean }): string {
  const game = row.game;
  if (game === undefined) return "";
  const line = lineOfGame(game);
  const paid = view.dayPaid || game.dayPaid;
  const items = cardItemsOf(board, row, view);
  if (paid) {
    if (game.disputed) return "Пока спор открыт, доли и выплата не меняются.";
    if (line === 2) return "Решение Генгара по выплаченному дню оспорить нельзя.";
    if (line === 3) return "Решение окончательное.";
    return items.length > 0 ? "Наведите на пункт: здесь будет, что он изменит." : "День выплачен: доли закрыты.";
  }
  if (game.disputed) return "Пока спор открыт, доли не меняются. Ответ появится в строке продажи.";
  if (line === 3 && game.actions.includes("mine")) return "Вы отказались от этой доли. Передумали: «Вернуть себе».";
  if (line === 3 && game.actions.includes("not_mine")) return "Долю отдал владелец. Не согласны: «Не моя», владелец узнает.";
  if (line === 3) return "Решение окончательное: изменить его нельзя.";
  if (line === 2) {
    const appeal = items.find((one) => one.act === "appeal");
    return appeal !== undefined ? `Генгар решил по переписке. Не согласны: «${appeal.label.replace("…", "")}».` : "Генгар решил по переписке.";
  }
  if (line === 1 && game.actions.includes("withdraw")) return `${othersOf(row) || "Коллега"} видит передачу сразу. Пока доля не попала в отчёт коллеги, передачу можно отменить.`;
  // The one a colleague's move gave a share has «Не моя»; its author, once the share is in the colleague's report, has
  // nothing left to press: the words never tell them a share was given to them.
  if (line === 1 && game.actions.includes("not_mine")) return "Коллега отдал вам долю. Не согласны: «Не моя», доля вернётся тому, кто отдал.";
  if (line === 1 && game.decisionId !== null) return "Передача доли уже в отчёте получателя: отменить её нельзя.";
  if (myPercentOf(game) === 0) return `По правилу продажа не ваша${row.reasonWords === "" ? "" : `: ${row.reasonWords}`}.`;
  return items.length > 0 ? "Продажа ваша по правилу. Изменить её можно и после учёта." : "Продажа ваша по правилу.";
}

/**
 * The quote of a decision's why in the card: who decided — Gengar's always «Решил Генгар» (whatever the row says now:
 * «апелляция у Марты»), else in Hub's words of the row («Решение Марты»).
 */
export function cardQuoteOf(row: Row): { by: string; text: string; tone: "card" | "final" } | null {
  const game = row.game;
  const why = game?.why?.trim() ?? "";
  if (game === undefined || why === "") return null;
  const line = lineOfGame(game);
  if (line === 2) return { by: "Решил Генгар", text: why, tone: "card" };
  const head = upper(row.reasonWords.split(":")[0]?.trim() ?? "");
  return { by: head !== "" ? head : "Решение", text: why, tone: "final" };
}

/**
 * The toast after a strip's press. «Не согласен» is said by the row as Hub answered it (`row` — the fresh one): on
 * Gengar's line «Спор у Генгара, ответит до 14:30», with the decider «Спор решит Марта».
 */
export function stripToastOf(board: Board, row: Row, act: StripAct): string {
  const from = row.incoming?.from.forms;
  if (act === "unask") return row.ask?.taken === true ? `Продажа снова ${row.ask.toUser?.forms.gen ?? row.rule.owner.words}` : "Вопрос отменён";
  if (act === "understood") return "Записано";
  if (act === "agree") return row.incoming?.statement === "share" ? "Продажа теперь пополам" : `Продажа теперь ${from?.gen ?? "коллеги"}`;
  return disputeJudgeOf(board, row);
}

/** Gengar's card under a row, in words. */
export interface CardWords {
  /** `open` — awaiting explicit acceptance; `late` — after the report was counted; `declined`; `superseded` — decided otherwise. */
  state: "open" | "late" | "declined" | "superseded";
  head: string;
  /** What it changes in the person's sum: «−$24.00»; null — nothing. */
  delta: string | null;
  why: string | null;
  /** The line beside the presses. */
  note: string;
}
export function cardWordsOf(board: Board, row: Row, card: NonNullable<Row["proposal"]>): CardWords | null {
  // A card of a comment is the row's comment («написал Генгар»), never «Было …, стало …».
  if (card.kind !== "owner_change") return null;
  const from = upper(card.from?.words ?? "");
  const to = upper(card.to?.words ?? "");
  if (card.superseded === true) return { state: "superseded", head: `предлагал «${to}»`, delta: null, why: null, note: `Решено иначе: ${row.reasonWords}.` };
  if (card.state === "declined") {
    return { state: "declined", head: `предлагал «${to}»`, delta: null, why: null, note: `Оставили «${from}». Сумма не изменилась.` };
  }
  if (card.state !== "proposed" && card.state !== "late") return null;
  const late = card.state === "late";
  return {
    state: late ? "late" : "open",
    head: `вместо «${from}» записать «${to}»`,
    delta: changeWords(row, card.to, card.deltaMills) || null,
    why: card.why,
    note: card.deltaMills < 0 ? "Сумма изменится только после принятия."
      : board.phase === "confirm" ? "Вернитесь в черновик и выберите, как записать продажу." : "Запишите продажу в открытой смене.",
  };
}

// ── the rail ──────────────────────────────────────────────────────────────────

/** A line of the rail with the way to its rows: each row its own link (its fan, or `link`), or one link for all. */
export interface RailLine {
  key: string;
  mark: Mark | "spin";
  tone: "ok" | "wait" | "tint" | null;
  text: string;
  /** A second, quieter line. */
  small: string | null;
  rows: Row[];
  /** The link's words; null — each row by its fan. */
  link: string | null;
  /** One link lights every row (Hub's found ones). */
  together: boolean;
  /** «Написать»: the next sale without a comment. */
  bare?: boolean;
}
const line = (key: string, mark: RailLine["mark"], tone: RailLine["tone"], text: string, more: Partial<RailLine> = {}): RailLine =>
  ({ key, mark, tone, text, small: null, rows: [], link: null, together: false, ...more });

/** «Ждут ответа, в сумму не входят»: the rows of the questions and claims still open that count nothing now. */
export const waitingRows = (board: Board) => {
  const keys = new Set(board.waiting.filter((one) => one.why === "ask" || one.why === "incoming").map((one) => one.key));
  return allRows(board).filter((row) => keys.has(row.key) && row.amountMills === 0);
};

/** Hub's check of the wallets and Gengar's of the chats, while the report is checked and to be confirmed. */
export function checksOf(board: Board, own: boolean): RailLine[] {
  const candidate = board.candidate;
  if (candidate === null || (board.phase !== "checking" && board.phase !== "confirm")) return [];
  const hub = candidate.hub;
  const named = (state: string) => hub.pages.filter((page) => page.state === state).map((page) => page.pageLabel).join(", ");
  const out: RailLine[] = [];
  if (own && candidate.signatureDeclined === true) out.push(line("declined", "pen", "wait", "Проверка нашла изменения: проверьте и подтвердите"));
  switch (hub.state) {
    case "running": out.push(line("hub", "spin", null, "Hub сверяет суммы с кошельками")); break;
    case "matched": out.push(line("hub", "check", "ok", "Hub: суммы сошлись с кошельками")); break;
    case "found": {
      const found = allRows(board).filter((row) => row.foundByHub === true);
      out.push(line("hub", "plus", "wait", `Hub дочитал кошельки: ещё ${salesCount(hub.foundCount)}, ${plus(hub.foundMills)}`, { rows: found, link: "Показать", together: true }));
      break;
    }
    // «Можно подтвердить» only where the person can: in «Проверка» there is no «Подтверждаю» yet.
    case "unchecked":
      out.push(line("hub", "clock", "wait", `Hub не сверил ${named("unchecked")}`, { small: board.phase === "checking" ? "Сверка придёт позже." : "Можно подтвердить, сверка придёт позже." }));
      break;
    // ChatSpace reads the statement on the board's ask within a minute or two; the check lets the person confirm after 10.
    case "statement": out.push(line("hub", "spin", null, `Ждём выписку ${named("statement")}`, { small: "Не дольше 10 минут" })); break;
  }
  const gengar = candidate.gengar.state;
  const found = gengar === "found" ? gengarFoundRows(board) : [];
  if (gengar === "reading") out.push(line("gengar", "spin", null, "Генгар читает переписки", { small: "Обычно пара минут, не дольше 10" }));
  else if (gengar === "silent") out.push(line("gengar", "clock", "wait", "Генгар молчит 10 минут", { small: "Можно подтвердить по проверке Hub, его проверка придёт позже." }));
  else if (found.length > 0) out.push(line("gengar", "spark", "tint", gengarFoundWords(found), { rows: found }));
  else if (gengar === "found" || gengar === "clean") out.push(line("gengar", "check", "ok", "Генгар прочитал переписки: замечаний нет"));
  if (board.phase === "confirm") {
    const waiting = waitingRows(board);
    if (waiting.length > 0) out.push(line("waiting", "people", "wait", "Ждут ответа, в сумму не входят", { rows: waiting }));
  }
  return out;
}

/** «Генгар предложил 2 правки и 1 комментарий». */
function gengarFoundWords(rows: Row[]): string {
  const edits = rows.filter((row) => row.proposal?.kind === "owner_change").length;
  const notes = rows.length - edits;
  return `Генгар предложил ${[
    edits ? `${edits}\u00a0${plural(edits, "правку", "правки", "правок")}` : "",
    notes ? `${notes}\u00a0${plural(notes, "комментарий", "комментария", "комментариев")}` : "",
  ].filter(Boolean).join(" и ")}`;
}

/** What wants a look, each with the way to its rows. `own` — the person's own board; a reader sees what concerns all. */
export function noticesOf(board: Board, report: Report, own: boolean): RailLine[] {
  const out: RailLine[] = [];
  const rows = allRows(board);
  const editing = board.phase === "draft";
  if (own) {
    const lost = editing ? rows.find(isLost) : undefined;
    if (lost) out.push(line("lost", "plus", "wait", `Нет в Hub: ${fanOf(lost)}, ${plus(lost.netMills)}.`, { rows: [lost], link: "Показать" }));
    for (const row of rows.filter((one) => one.incoming?.state === "asked")) {
      out.push(line(`in-${row.key}`, "people", "wait", `${row.incoming!.from.forms.nom} оспаривает вашу продажу ${fanOf(row)}, ${usd(row.netMills)}.`, { rows: [row], link: "Показать" }));
    }
    for (const row of rows.filter((one) => takenFromMeOpen(one) && one.incoming!.canAnswer && one.attention)) {
      out.push(line(`take-${row.key}`, "people", "wait", `${row.incoming!.from.forms.nom} записывает себе вашу продажу ${fanOf(row)}, ${usd(row.netMills)}.`, { rows: [row], link: "Показать" }));
    }
    if (editing) {
      const waiting = waitingRows(board);
      if (waiting.length > 0) out.push(line("waiting", "clock", "wait", "Ждут ответа, в сумму не входят:", { rows: waiting }));
      const bare = bareRows(board);
      if (bare.length > 0) out.push(line("bare", "note", "wait", `Без комментария: ${salesCount(bare.length)} от\u00a0$30.`, { link: "Написать", bare: true }));
    }
  }
  if (board.phase !== "counted") return out;
  if (own) {
    // A sale after the hand-in comes to the next shift by itself: said calmly, nothing to press (the sale game).
    const late = rows.filter(isLateOpen);
    if (late.length > 0) {
      out.push(line("late", "plus", null, late.length === 1
        ? `После сдачи появилась продажа ${fanOf(late[0]!)}, ${usd(late[0]!.netMills)}: учтётся в следующей смене.`
        : `После сдачи появилось ${salesCount(late.length)}: учтутся в следующей смене.`, { rows: [late[0]!], link: "Показать" }));
    }
    const cards = rows.filter((row) => row.proposal?.kind === "owner_change" && row.proposal.state === "late");
    if (cards.length > 0) out.push(line("cards", "spark", "wait", `Генгар дочитал: ${cards.length}\u00a0${plural(cards.length, "правка", "правки", "правок")}.`, { rows: [cards[0]!], link: "Показать" }));
  }
  if (board.candidate?.gengar.state === "silent") out.push(line("silent", "clock", null, "Подтверждён по проверке Hub. Генгар дочитает позже, его проверка придёт сюда же."));
  if (own) out.push(...postLinesOf(board, report));
  return out;
}

/**
 * The post in «Отчётность»: late, not seen yet. Never «Пост изменился» (the sale game): a counted report changes one line
 * at a time by a quiet version, and nobody is asked to fix a post for it.
 */
function postLinesOf(board: Board, report: Report): RailLine[] {
  const post = board.post ?? null;
  const out: RailLine[] = [];
  if (post?.late && post.copiedAt === null) {
    out.push(line("post-late", "clock", "wait", `Пост за ${day(`${report.shift.reportDate}T12:00:00+03:00`)} опоздал больше чем на сутки: сам он в учёт не попадёт`));
  }
  if (post && post.copiedAt !== null && post.seen === false) {
    out.push(line("post-unseen", "clock", null, "Пост в «Отчётность» ещё не пришёл"));
  }
  return out;
}

/** The rail's label over the total. */
export function sumLabelOf(board: Board, own: boolean): string {
  if (board.phase === "checking" && board.candidate !== null) return `Сдано в ${clock(board.candidate.madeAt)}`;
  if (!own) return "Продаж в отчёте";
  return "Ваши продажи";
}

/** The line under the phase's press: what it signs, said before it is pressed (owner, 19.11), Hub's count and sum. */
export function pressLineOf(board: Board, report: Report, view: { own: boolean; preview: boolean; host: "tab" | "frame" }): string {
  if (view.preview) return "";
  // A gone shift's report: nobody changes it, the owner keeps it in force or cancels it.
  if (report.gone != null) return report.gone.counts && !report.gone.kept && report.gone.moving !== true ? "Отчёт ждёт решения владельца." : "";
  if (!view.own) return `Менять этот отчёт может только ${report.shift.personName}.`;
  const what = `${salesCount(board.totals.count)} на ${usd(board.totals.nowMills)}`;
  switch (board.phase) {
    case "draft": return `Сдавая, вы подтверждаете ${what} и отвечаете за них материально.`;
    case "checking":
      // The second step is easy to miss (19.11: a person closed the board while it checked and never confirmed).
      return board.candidate?.signed === true
        ? `${view.host === "frame" ? "Можно свернуть" : "Можно закрыть"}: ничего не найдём, отчёт учтётся сам. Найдём, позовём подтвердить.`
        : "Дальше «Подтверждаю»: без него отчёт не учтён.";
    case "confirm": return `Вы подтверждаете ${what} и отвечаете за них материально.`;
    default: {
      const copied = (slug: string) => board.post?.models.find((model) => model.modelSlug === slug)?.copiedAt != null;
      return report.posts.some((one) => !copied(one.modelSlug)) ? "Вставьте пост в «Отчётность». Только текст, скрины не нужны." : "Только текст, скрины не нужны.";
    }
  }
}

/** A line of «Мимо площадки»: where it stands with the owner. */
export function offPlatformStateOf(state: "pending" | "confirmed" | "rejected", pageLabel: string | null | undefined): string {
  if (state === "pending") return "ждёт подтверждения владельца";
  if (state === "confirmed") return `владелец подтвердил${pageLabel ? `: в сумме ${pageLabel}` : ""}`;
  return "владелец отклонил: в итог не входит";
}
