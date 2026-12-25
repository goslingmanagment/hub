import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate, type To } from "react-router";
import { notifyManager } from "@tanstack/react-query";
import type { ShiftReportResponse } from "@agency_hub_core/contracts";
import { KernelApiError, hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { FrameCaps } from "@/shared/frame/frame";
import { previewId } from "@/app/document";
import { holdRows, useMoneyOff } from "@/shared/rows/useBuilt";
import { useBoardWrite, type Write } from "./data";
import { phaseConflictReport } from "./reread";
import { stickOf } from "./floating";
import {
  agentNote,
  allRows,
  canTick,
  choiceToast,
  deciderForms,
  deciderOf,
  canGame,
  giveTarget,
  hasDoor,
  isDraftWord,
  keyOfTransaction,
  lineOfGame,
  noteOf,
  oldWayOwn,
  pickOf,
  rowByKey,
  tickChoice,
  upper,
  type Board,
  type Choice,
  type Row,
} from "./model";
import { inFlight, writeOrder } from "./saves";
import { FRAME_CAP_FIND_NULL, type PortTransport } from "@/shared/frame/transport";
import { useBoardExtension } from "./useBoardExtension";
import { disagreedToastOf, stripToastOf, type StripAct } from "./words";

/**
 * The «Отчёт» board's state and writes, in one place: what is open (the «чья» menu, a row's form, a panel), what is lit
 * and selected, and every press as Hub's write. Everything the board shows is Hub's `board`; a press is a write, and the
 * board is Hub's answer. The parts (Header, PageCard, SaleRow, OwnerMenu, Rail) only draw it and call these; the text
 * being typed stays in its field (the board is not drawn again for a letter), only its save comes here.
 *
 * In a tab there is no site under the board: no «Свернуть», and a sale's number is plain text. In the frame «Свернуть»
 * hides the frame, the number asks the extension to find the row on the site (useBoardExtension.ts).
 */

export type Host = "tab" | "frame";

/** The form of why under a row: the word chosen; the line itself is the form's own. */
export interface AskOpen { key: string; choice: Choice; initial: string; preview?: boolean }
/** «Не согласен» with Gengar's card. */
/**
 * «Отдать…» under a row: to whom first (the form keeps what is typed itself), and the line it opened on (`lineHashes`);
 * null — Hub said it is another now and the form says so: the one shown at the next press.
 */
export interface GiveOpen { key: string; toUserId: number | null; lineHash: string | null | undefined }
/** The toast's one press («Отменить» a move just made, «Открыть» a shift), alive while the toast is; `undo` — ⌘Z too. */
export interface ToastAct { label: string; run: () => void; undo?: boolean }
/** A sale's comment the board does not have yet; `over`: the board on screen when Hub took it, null while it is on its way. */
interface HeldNote { text: string; over: Board | null }
/** What floats over the board besides the «чья» menu: «Ещё», its two windows, the keys. */
export type Panel = "more" | "off" | "find" | "keys" | null;

/** How long a lit row stays lit (its fade). */
const LIT_MS = 2_600;

export function useBoard({ report, host, transport, light, findOnOpen }: {
  report: ShiftReportResponse & { board: Board };
  host: Host;
  transport: PortTransport | null;
  /** The row to light when the board opens (`?sale=`, a matter's link). */
  light: number | null;
  /** «Найти продажу» open when the board opens (`?find=1`: «Не вижу свою продажу» of a counted report led here). */
  findOnOpen?: boolean;
}) {
  const board = report.board;
  const shiftId = report.shift.id;
  // A gone shift's report (`gone`: the shift cancelled or merged after it was counted) is read as anyone else's, its own
  // person's too: no press, no post to copy, it waits for the owner.
  const own = previewId === null && report.access === "own" && report.gone == null;
  // The preview: Hub's flag; from an older server, whether this shift is a board shift, else the person's switch.
  const preview = own && (board.preview ?? (report.boardShift === false || report.enabled === false));
  // «Найти продажу» opens only where a sale is added: a draft (a shift handed in meanwhile shows its board as it is).
  const findHere = previewId === null && findOnOpen === true && board.phase === "draft";
  // An extension that finds a sale with no number in Hub by the site's id names `find-null` in the frame's address.
  const caps = useContext(FrameCaps);
  const findsNull = host === "frame" && caps.has(FRAME_CAP_FIND_NULL);
  const editing = own && !preview && board.phase === "draft";
  const navigate = useNavigate();
  // The board's writes in one order: an older answer never replaces a newer board (saves.ts).
  const [order] = useState(writeOrder);
  const write = useBoardWrite(shiftId, order);
  // Without a word from Hub nothing is signed or moved: what the board shows may be old already.
  const pending = useMoneyOff() || write.isPending;
  // The comments (for the next shift, a sale's) and the copy's mark write apart: their saves never hold the phase's
  // press, nor show it as on its way.
  const commentWrite = useBoardWrite(shiftId, order);
  const noteWrite = useBoardWrite(shiftId, order);
  const copyWrite = useBoardWrite(shiftId, order);
  const mainRef = useRef<HTMLElement>(null);

  // ── what is open ──
  const [menu, setMenu] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  /** Panel queued to open right after a phase transition (e.g. «Не вижу свою продажу» from «Подтвердите»), or on open. */
  const pendingPanel = useRef<Panel>(findHere ? "find" : null);
  const [ask, setAsk] = useState<AskOpen | null>(null);
  /** The sale whose comment is being written; its text is the field's (`noteDraft`). */
  const [edit, setEdit] = useState<string | null>(null);
  const noteDraft = useRef("");
  /** The comments just saved, by row: each stands in its row until the board that has it comes. */
  const [heldNotes, setHeldNotes] = useState<ReadonlyMap<string, HeldNote>>(() => new Map());
  /** The sale game's forms under a row: «Отдать…», «Спор», and the open «Почему» of a verdict. */
  const [give, setGive] = useState<GiveOpen | null>(null);
  const [disputeOpen, setDisputeOpen] = useState<string | null>(null);
  /** «Не согласен: владельцу» on Gengar's decision: its line of why under the row. */
  const [appealOpen, setAppealOpen] = useState<string | null>(null);
  /**
   * Sales the ledger said a paid day holds (409 `day_paid`) since the board was read: those rows alone take only the
   * dispute, by the row as it stood (its decision, the report's version); a fresh read of either clears it. The paid seal
   * of the report itself is Hub's `board.dayPaid` alone.
   */
  const [paidRows, setPaidRows] = useState<ReadonlySet<string>>(() => new Set());
  const version = report.latest?.version ?? 0;
  const paidKey = useCallback((row: Pick<Row, "transactionId" | "game">) => `${row.transactionId ?? 0}:${row.game?.decisionId ?? 0}:${version}`, [version]);
  const paidOf = useCallback((row: Row) => row.game?.dayPaid === true || paidRows.has(paidKey(row)), [paidRows, paidKey]);
  /** A narrow board: the rail opened under its sticky summary («Детали», «Чек»). */
  const [railOpen, setRailOpen] = useState(false);
  const [beforeOpen, setBeforeOpen] = useState<Record<string, boolean>>({});
  /** Lit rows (a link, Hub's found ones, a fresh write) for a moment, and the row the keys stand on. */
  const [lit, setLit] = useState<string[]>(light ? [keyOfTransaction(light)] : []);
  const [selected, setSelected] = useState<string | null>(null);
  /** «Подтверждаю» was refused because the board changed: what the person saw, for «было …». */
  const [seenMills, setSeenMills] = useState<number | null>(null);
  const editRef = useRef(edit);
  editRef.current = edit;
  /** The board now, for a press that comes later (the toast's «Отменить»). */
  const boardRef = useRef(board);
  boardRef.current = board;

  // ── the toast: a word for 2.8 s; with its press («Отменить») 7 s, held while the pointer or the focus is on it ──
  const [toastText, setToastText] = useState<{ text: string; on: boolean; act: ToastAct | null; ms: number; serial: number }>({ text: "", on: false, act: null, ms: 0, serial: 0 });
  const toastTimer = useRef<number | null>(null);
  const toastLeft = useRef<{ ms: number; since: number }>({ ms: 0, since: 0 });
  const hideToast = useCallback(() => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = null;
    setToastText((one) => ({ ...one, on: false, act: null }));
  }, []);
  const armToast = useCallback((ms: number) => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastLeft.current = { ms, since: Date.now() };
    toastTimer.current = window.setTimeout(hideToast, ms);
  }, [hideToast]);
  const toast = useCallback((text: string, act: ToastAct | null = null) => {
    const ms = act === null ? 2_800 : 7_000;
    setToastText((one) => ({ text, on: true, act, ms, serial: one.serial + 1 }));
    armToast(ms);
  }, [armToast]);
  /** The pointer or the focus on the toast holds it; leaving lets it run out what was left. */
  const holdToast = useCallback((hold: boolean) => {
    if (hold) {
      if (toastTimer.current === null) return;
      window.clearTimeout(toastTimer.current);
      toastTimer.current = null;
      toastLeft.current = { ms: Math.max(1_000, toastLeft.current.ms - (Date.now() - toastLeft.current.since)), since: Date.now() };
    } else if (toastTimer.current === null) {
      armToast(toastLeft.current.ms);
    }
  }, [armToast]);
  /** ⌘Z / Ctrl+Z while the toast with its press is alive. */
  const toastActRef = useRef<ToastAct | null>(null);
  toastActRef.current = toastText.on ? toastText.act : null;
  const pressToast = useCallback((keys = false): boolean => {
    const act = toastActRef.current;
    if (act === null || (keys && act.undo !== true)) return false;
    hideToast();
    act.run();
    return true;
  }, [hideToast]);
  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);

  /** Another shift's board (`goShift` below): the toast's «Открыть» of a sale already in another report takes it. */
  const goShiftRef = useRef<(target: number, withFind: boolean) => void>(() => {});
  /**
   * A write and its toast; a failure says itself — unless `local` takes its reason (a form that says it in place: the
   * stale shares of «Отдать…»). A paid day the ledger found since the board was read turns the board to it.
   */
  const runWith = useCallback(async (mutate: typeof write.mutateAsync, one: Write, done?: string | null | ((answer: unknown) => string | null),
    local?: (reason: string | undefined) => boolean): Promise<boolean> => {
    try {
      const answer = await mutate(one);
      const text = typeof done === "function" ? done(answer) : done;
      if (text) toast(text);
      return true;
    } catch (error) {
      const status = hubErrorStatus(error);
      const reasonOf = error instanceof KernelApiError ? (error.body as { reason?: unknown } | null)?.reason : undefined;
      const reason = typeof reasonOf === "string" ? reasonOf : undefined;
      const said = error instanceof KernelApiError ? (error.body as { message?: unknown } | null)?.message : undefined;
      // An appeal refused on a paid day says so; the row keeps what else it takes (its own day may be unpaid).
      if (reason === "day_paid" && one.op !== "appeal") {
        const transactionId = "transactionId" in one ? one.transactionId : null;
        const row = transactionId === null ? null : allRows(boardRef.current).find((candidate) => candidate.transactionId === transactionId) ?? null;
        if (row !== null) setPaidRows((was) => new Set([...was, paidKey(row)]));
      }
      if (local?.(reason) === true) return false;
      // «Уже в вашем отчёте смены …»: the way to that report from the toast.
      const shiftOf = error instanceof KernelApiError ? (error.body as { shiftId?: unknown } | null)?.shiftId : undefined;
      if (reason === "already_in_report" && typeof shiftOf === "number" && typeof said === "string") {
        toast(said, { label: "Открыть", run: () => goShiftRef.current(shiftOf, false) });
        return false;
      }
      // The sale game's refusals say themselves in Hub's own Russian words (the day, the colleague, why).
      const hubWords = typeof said === "string" && /[а-яё]/iu.test(said) ? said : null;
      toast(reason === "claim_settled" ? "Эта продажа уже решена: изменить её может только решающий"
        : reason === "card_dispute" ? "Продажа ждёт решающего. Передумали? Нажмите «Вернуть правку»"
        : reason === "sale_not_matched" ? "Не удалось точно найти продажу. Укажите номер транзакции или точные данные фана и сумму."
        : reason === "already_decided" ? "По этой продаже уже есть решение владельца"
        : reason === "day_paid" ? (one.op === "appeal" ? "Решение Генгара по выплаченному дню оспорить нельзя" : "День уже выплачен: оспорить можно только у владельца")
        : reason === "stale" ? "Пока вы смотрели, продажа изменилась: доска обновилась"
        : (reason === "already_in_report" || reason === "arriving" || reason === "ledger_unavailable") && hubWords !== null ? hubWords
        : hubWords !== null && status === 409 ? hubWords
        : phaseConflictReport(error) !== null ? "Сейчас это не меняется: доска обновилась"
        : status === 429 ? "Слишком много попыток: попробуйте через минуту"
        : status === 401 && host === "frame" ? "ChatGoose не вошёл в Hub: войдите в расширении"
        : status === null || status >= 500 ? (one.op === "confirm" ? "Hub не ответил: неизвестно, учтён ли отчёт" : "Hub не ответил: неизвестно, сохранилось ли")
        : "Не получилось. Hub вернул ошибку");
      return false;
    }
  }, [toast, host, paidKey]);
  const sendWrite = write.mutateAsync;
  const run = useCallback((one: Write, done?: string | null | ((answer: unknown) => string | null), local?: (reason: string | undefined) => boolean) =>
    runWith(sendWrite, one, done, local), [runWith, sendWrite]);
  /**
   * A write whose form is open over the board: on rows the board would move before the answer comes and the form closes, and
   * the form would say what was just done as if it were still to do.
   */
  const runHeld = useCallback(async (...asked: Parameters<typeof run>) => {
    const letGo = holdRows("report");
    try {
      return await run(...asked);
    } finally {
      letGo();
    }
  }, [run]);

  // ── the comment for the next shift: each field registers its save, the phase's presses wait for it ──
  const memoFlushes = useRef(new Set<() => Promise<boolean>>());
  const sendComment = commentWrite.mutateAsync;
  /**
   * One field's save: true — Hub has it, or the phase takes comments no more (409 `phase`: handed in meanwhile; its toast
   * says so): the field stops waiting and sends it no more, and nothing waits for it.
   */
  const saveComment = useCallback(async (comment: string, modelSlug: string | null) => {
    const refused = { phase: false };
    const saved = await runWith(sendComment, modelSlug === null ? { op: "comment", comment } : { op: "comment", comment, modelSlug }, undefined, (reason) => {
      refused.phase = reason === "phase";
      // Said as any write's refusal is: the toast stays.
      return false;
    });
    return saved || refused.phase;
  }, [runWith, sendComment]);
  /** Every comment field's save: true — Hub has them all (a failed one said itself in its toast). */
  const flushMemos = useCallback(async () => (await Promise.all([...memoFlushes.current].map((flush) => flush()))).every(Boolean), []);

  // ── scrolling to a row ──
  const reveal = useCallback((key: string, how: "center" | "near") => {
    const main = mainRef.current;
    const element = main?.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`);
    if (!main || !element) return;
    const box = element.getBoundingClientRect();
    const view = main.getBoundingClientRect();
    // A narrow board's sticky summary covers the list's top: a row is seen under it.
    const stick = stickOf(main);
    if (how === "near") {
      // The keys move a row at a time: scroll only as far as it takes to see it whole.
      if (box.top < view.top + 72 + stick) main.scrollTop -= view.top + 72 + stick - box.top;
      else if (box.bottom > view.bottom - 24) main.scrollTop += box.bottom - view.bottom + 24;
      return;
    }
    const y = box.top - view.top + main.scrollTop - Math.max(80 + stick, (main.clientHeight - element.offsetHeight) / 2);
    main.scrollTo({ top: Math.max(0, y), behavior: reducedMotion() ? "auto" : "smooth" });
  }, []);
  const pendingReveal = useRef<string | null>(light ? keyOfTransaction(light) : null);
  useLayoutEffect(() => {
    const key = pendingReveal.current;
    if (key === null) return;
    pendingReveal.current = null;
    reveal(key, "center");
  });
  // A lit row fades and is ordinary again: its hover and the keys' fill come back.
  useEffect(() => {
    if (lit.length === 0) return;
    const timer = window.setTimeout(() => setLit([]), LIT_MS);
    return () => window.clearTimeout(timer);
  }, [lit]);

  /** Light a row and bring it into view, its folded group opened. */
  const show = useCallback((key: string) => {
    const row = rowByKey(board, key);
    if (!row) return;
    setMenu(null);
    setLit([key]);
    setSelected(key);
    if (row.before !== null) setBeforeOpen((open) => ({ ...open, [row.pageLabel]: true }));
    pendingReveal.current = key;
  }, [board]);
  /** Light several rows (Hub's found ones) and go to the first. */
  const showMany = useCallback((keys: string[]) => {
    const rows = keys.map((key) => rowByKey(board, key)).filter((row): row is Row => row !== null);
    if (rows.length === 0) return;
    setMenu(null);
    setLit(rows.map((row) => row.key));
    pendingReveal.current = rows[0]!.key;
  }, [board]);
  /**
   * A row a write is adding (a sale from «Найти продажу»): shown when Hub's board has it. The press's own `show` is
   * bound to the board before the write, where the row is not yet.
   */
  const pendingShow = useRef<string | null>(null);
  const showLater = useCallback((key: string) => {
    pendingShow.current = key;
  }, []);
  useEffect(() => {
    const key = pendingShow.current;
    if (key === null || rowByKey(board, key) === null) return;
    pendingShow.current = null;
    show(key);
  }, [board, show]);
  // A link to a row (`?sale=`, a matter's link): opens its folded group if it is there, lights and scrolls to it.
  useEffect(() => {
    if (light) show(keyOfTransaction(light));
    // Once, on the board the link opened.
  }, []);

  const { hidden, findKey, miss, setMiss } = useBoardExtension({ transport, shiftId, board, show, toast });

  // Gengar's late reading after «по проверке Hub»: «замечаний нет» clears the waiting line.
  const gengarWas = useRef(board.candidate?.gengar.state ?? null);
  useEffect(() => {
    const now = board.candidate?.gengar.state ?? null;
    if (board.phase === "counted" && gengarWas.current === "silent" && now === "clean") toast("Генгар дочитал: замечаний нет");
    gengarWas.current = now;
  }, [board.phase, board.candidate?.gengar.state, toast]);
  // A new phase closes what belonged to the old one: the windows, the menu, the forms of a draft.
  useEffect(() => {
    const next = pendingPanel.current;
    pendingPanel.current = null;
    setPanel(next);
    setMenu(null);
    setAsk(null);
    setGive(null);
    setDisputeOpen(null);
    setAppealOpen(null);
    // «Было …» lives while the board waits for the second press.
    if (board.phase !== "confirm") setSeenMills(null);
  }, [board.phase]);
  // The menu or the card of a row that has nothing to open any more (Hub's answer, a colleague's word) closes.
  const menuRow = menu === null ? null : rowByKey(board, menu);
  useEffect(() => {
    if (menu !== null && (menuRow === null || !hasDoor(board, menuRow, own, preview))) setMenu(null);
  }, [board, menu, menuRow, own, preview]);

  // ── comments ──
  /** The text of a comment the board does not have yet; null: the board says what the row's comment is. */
  const heldNoteOf = useCallback((key: string): string | null => {
    const held = heldNotes.get(key);
    return held !== undefined && (held.over === null || held.over === board) ? held.text : null;
  }, [heldNotes, board]);
  /** The comment a row shows: the one just saved (an empty one is none), else the board's. */
  const noteShown = (row: Row): ReturnType<typeof noteOf> => {
    const held = heldNoteOf(row.key);
    if (held === null) return noteOf(row);
    return held === "" ? null : { text: held, by: null };
  };
  /**
   * Save the open comment: an empty one deletes it. The word of the sale is not sent: Hub keeps it as it stands. True —
   * Hub has every comment saved on this board: this one, and any still on its way (Enter closed it a moment ago); a save
   * that failed (its toast says so) opens the comment again with what was typed, unless another one is open by then.
   */
  const sendNote = noteWrite.mutateAsync;
  const [noteSaves] = useState(inFlight);
  const commitNote = useCallback(async (): Promise<boolean> => {
    const open = editRef.current;
    if (open === null) return noteSaves.settled();
    // Closed at once: a second press in the same moment (Enter, then a button) saves nothing twice; it waits for this save.
    editRef.current = null;
    setEdit(null);
    const row = rowByKey(board, open);
    if (!row || row.transactionId === null) return noteSaves.settled();
    const typed = noteDraft.current;
    const text = typed.trim();
    const shown = heldNoteOf(open);
    const was = shown ?? (row.note?.by === "person" ? row.note.text : "");
    const agent = shown === null ? agentNote(row) : null;
    if (text === was || (was === "" && agent !== null && text === agent)) return noteSaves.settled();
    const held: HeldNote = { text, over: null };
    setHeldNotes((all) => new Map(all).set(open, held));
    void noteSaves.track(runWith(sendNote, { op: "line", transactionId: row.transactionId, body: { note: text === "" ? null : text } }).then((ok) => {
      // Saved: the text stands over this board, the next one has it. Not saved: Hub's comment stands again.
      const over = boardRef.current;
      setHeldNotes((all) => {
        if (all.get(open) !== held) return all;
        const next = new Map(all);
        if (ok) next.set(open, { text, over });
        else next.delete(open);
        return next;
      });
      if (!ok && editRef.current === null && rowByKey(boardRef.current, open)?.canNote === true) {
        noteDraft.current = typed;
        setEdit(open);
      }
      return ok;
    }));
    return noteSaves.settled();
  }, [board, runWith, sendNote, noteSaves, heldNoteOf]);
  const openNote = useCallback((key: string, draft?: string) => {
    const row = rowByKey(board, key);
    if (!row) return;
    if (editRef.current === key) {
      void commitNote();
      return;
    }
    void commitNote();
    setAsk(null);
    setMenu(null);
    setSelected(key);
    noteDraft.current = draft ?? heldNoteOf(key) ?? row.note?.text ?? agentNote(row) ?? "";
    setEdit(key);
  }, [board, commitNote, heldNoteOf]);
  const cancelNote = useCallback(() => {
    const open = editRef.current;
    setEdit(null);
    if (open !== null) focusRow(open);
  }, []);

  // ── the menu, the tick, the questions ──
  const unask = useCallback((row: Row) => {
    if (row.transactionId === null) return Promise.resolve(false);
    return run({ op: "unask", transactionId: row.transactionId }, stripToastOf(board, row, "unask"));
  }, [run, board]);

  const apply = async (row: Row, choice: Choice) => {
    setMenu(null);
    if (row.transactionId === null) return;
    const pick = pickOf(row, choice);
    if (pick === "none") return;
    if (pick === "unask") {
      await unask(row);
      return;
    }
    // A question, «Моя» without a line of why yet, a word the decider decides: the line of why first.
    const note = personNote(row);
    if (choice.needsWhy && !(choice.question === null && choice.line.statement === "mine" && note !== null)) {
      await commitNote();
      setAsk({ key: row.key, choice, initial: choice.asks?.to === "decider" && choice.question === null ? note ?? "" : "" });
      return;
    }
    setAsk({ key: row.key, choice, initial: "", preview: true });
  };

  const tick = async (row: Row) => {
    if (!canTick(board, row, preview) || row.transactionId === null) return;
    if (row.ask !== null && (row.ask.state === "asked" || row.ask.taken === true) && !oldWayOwn(row)) {
      await unask(row);
      return;
    }
    if (ask?.key === row.key) {
      setAsk(null);
      return;
    }
    const choice = tickChoice(row);
    if (choice) await apply(row, choice);
  };

  const sendAsk = async (text: string) => {
    if (ask === null) return;
    const row = rowByKey(board, ask.key);
    const why = text.trim();
    if (!row || row.transactionId === null) return;
    if (ask.preview) {
      if (await runHeld({ op: "line", transactionId: row.transactionId, body: { ...ask.choice.line } }, choiceToast(board, row, ask.choice))) setAsk(null);
      return;
    }
    if (why === "") return;
    const question = ask.choice.question;
    if (question === null) {
      if (await runHeld({ op: "line", transactionId: row.transactionId, body: { ...ask.choice.line, note: why } }, choiceToast(board, row, ask.choice))) setAsk(null);
      return;
    }
    const asks = ask.choice.asks;
    const transactionId = row.transactionId;
    const ok = await runHeld({ op: "ask", transactionId, statement: question.statement, shareWithUserId: question.shareWithUserId, note: why },
      asks?.to !== "colleague" ? `Вопрос ушёл ${deciderForms(board, row)?.dat ?? "владельцу"}`
        // A colleague with the board is told, not asked: the sale is written at once (owner, 2026-11-21), unless Hub
        // sent the word to the decider (their day is already paid, someone took the sale meanwhile): the row's own
        // words say which, never «Записано вам».
        : (answer) => {
          const fresh = boardOfAnswer(answer);
          const now = fresh === null ? undefined : allRows(fresh).find((one) => one.transactionId === transactionId);
          if (now?.ask != null && now.ask.taken !== true && now.reasonWords !== "") return upper(now.reasonWords);
          return `${question.statement === "share" ? "Записано пополам" : "Записано вам"}. ${asks.forms?.nom ?? "Коллега"} узнает`;
        });
    if (ok) setAsk(null);
  };

  /** A strip's press: take the question back, or answer a colleague's word. */
  const answer = (row: Row, act: StripAct) => {
    if (act === "unask") {
      void unask(row);
      return;
    }
    const claimId = row.incoming?.claimId;
    if (claimId === undefined) return;
    // «Не согласен» is said as Hub routed it (Gengar's line, or the decider): by the claim it answered.
    void run({ op: "claim", claimId, answer: act === "disagree" ? "disagree" : "agree" }, act !== "disagree" ? stripToastOf(board, row, act)
      : (answer) => disagreedToastOf(board, row, arbiterUntilOf(answer)));
  };

  // ── the site ──
  /**
   * Show the sale on the site under the frame: the extension finds the row; the frame hides until `show`. A sale with no
   * number in Hub only for an extension that finds it by the site's id (`find-null`).
   */
  const find = (row: Row) => {
    if (host !== "frame" || transport === null || (row.transactionId === null && !findsNull)) return;
    void commitNote();
    setMenu(null);
    setMiss(null);
    setSelected(row.key);
    // The frame folds while the extension looks: a «не найдено» waits for its `show`. A path that does not fold (a sale
    // it cannot look for on this site, `where: none`) posts `show` before the answer, so its toast is seen at once.
    hidden.current = true;
    findKey.current = row.key;
    transport.post({ t: "find", sale: {
      transactionId: row.transactionId, pageLabel: row.pageLabel, platform: row.platform, platformRef: row.platformRef, kind: row.kind,
      occurredAt: row.occurredAt, netMills: row.netMills, grossMills: row.grossMills, fanName: row.fan.name, fanHandle: row.fan.username,
    } });
  };

  const collapse = useCallback(() => {
    void commitNote();
    void flushMemos();
    setMenu(null);
    setPanel(null);
    hidden.current = true;
    transport?.post({ t: "collapse" });
  }, [commitNote, flushMemos, transport, hidden]);

  // ── the phase's presses ──
  /** A phase's press on its way, the saves before it included: ⌘Enter and the button never press it twice. */
  const pressing = useRef(false);
  /** Which press it is, for its look: from the press itself until the board that answers it is drawn. */
  const [pressed, setPressed] = useState<"submit" | "confirm" | "reopen" | null>(null);
  // The answer's board is drawn with the queries' own notice: the look ends right after it, never before.
  const endPress = () => notifyManager.schedule(() => setPressed(null));
  /**
   * «Сдать смену» / «Сдать заново» with what the rail shows: equal to the report, it is the person's signature. A comment
   * that did not save holds it back (its toast said why): the hand-in would go without it.
   */
  const submit = async () => {
    if (pressing.current || pending) return;
    pressing.current = true;
    setPressed("submit");
    try {
      const seen = { seenTotalMills: board.totals.nowMills, seenCount: board.totals.count, expectedContentHash: report.contentHash };
      const [note, memos] = await Promise.all([commitNote(), flushMemos()]);
      // A comment for the next shift typed while those saves ran goes too: the hand-in takes what the fields show.
      if (note && memos && (await flushMemos())) await run({ op: "submit", ...seen });
    } finally {
      pressing.current = false;
      endPress();
    }
  };

  /**
   * «Подтверждаю» signs one exact candidate and what the person saw (the rail's total and count). A board that changed
   * is refused with the fresh one: the person sees «было …» and presses again; never pressed by itself.
   */
  const confirm = async () => {
    const candidate = board.candidate;
    if (candidate === null || !board.canConfirm || !own || preview || pressing.current || pending) return;
    pressing.current = true;
    setPressed("confirm");
    try {
      const seen = { total: board.totals.nowMills, count: board.totals.count, hash: report.contentHash };
      if (!(await commitNote())) return;
      // Hub's refusals say themselves as every write's do (runWith: a phase that changed, a signed-out extension).
      await run({ op: "confirm", candidateId: candidate.id, seenTotalMills: seen.total, seenCount: seen.count, expectedContentHash: seen.hash }, (answer) => {
        const { confirmed, refused } = answer as { confirmed: boolean; refused: string | null };
        setSeenMills(!confirmed && (refused === "changed" || refused === "superseded") ? seen.total : null);
        return confirmed ? "Отчёт учтён" : refused === "changed" || refused === "superseded" ? "Отчёт изменился: проверьте его и подтвердите снова" : "Отчёт пока нельзя подтвердить";
      }, (reason) => {
        if (reason === "report_changed") setSeenMills(seen.total);
        return false;
      });
    } finally {
      pressing.current = false;
      endPress();
    }
  };

  const reopen = async (): Promise<boolean> => {
    setPressed("reopen");
    try {
      await Promise.all([commitNote(), flushMemos()]);
      return await run({ op: "reopen" });
    } finally {
      endPress();
    }
  };

  /**
   * Leave the board (another shift's, Workboard's main page, the current shift's), the comments typed here saved first:
   * one that did not save keeps the person here once, with what was typed (its toast says so); a second press leaves.
   */
  const leaveHeld = useRef(false);
  const leave = useCallback((to: To, options?: { replace?: boolean }) => {
    void Promise.all([commitNote(), flushMemos()]).then(([note, memos]) => {
      // A save that failed keeps the person here once (its toast says so); pressed again, they leave all the same.
      if ((note && memos) || leaveHeld.current) {
        leaveHeld.current = false;
        navigate(to, options);
      } else leaveHeld.current = true;
    });
  }, [commitNote, flushMemos, navigate]);

  /** Another shift's board. In the frame the address changes in place: the site's tab gets no step back into the frame's history. */
  const goShift = useCallback((target: number, withFind: boolean) => {
    if (host === "tab") leave(`/report/${target}${withFind ? "?find=1" : ""}`);
    else leave({ search: `?shift=${target}${withFind ? "&find=1" : ""}` }, { replace: true });
  }, [host, leave]);
  goShiftRef.current = goShift;

  /** The person's open shift's board, «Найти продажу» open on it (a counted report is closed: a sale is added there). */
  const goOpenShift = useCallback((withFind: boolean) => {
    const target = board.openShiftId ?? null;
    if (target === null) {
      toast("Найдёте и добавите продажу, когда начнёте смену");
      return;
    }
    goShift(target, withFind);
  }, [board.openShiftId, toast, goShift]);

  /**
   * «Не вижу свою продажу»: «Найти продажу» right away in a draft; from «Подтвердите» the report goes back to its draft
   * first («Вернуть в черновик»); a counted report is never reopened: the person's open shift, the search open there.
   */
  const openFind = async () => {
    if (!own || preview || pending) return;
    if (board.phase === "draft") {
      setMenu(null);
      setPanel("find");
      return;
    }
    if (board.phase === "confirm") {
      pendingPanel.current = "find";
      const ok = await reopen();
      if (!ok) pendingPanel.current = null;
      return;
    }
    if (board.phase === "counted") goOpenShift(true);
  };

  /** «Скопировать пост» of one model: only that model's text, never the posts joined («Отчётность» reads one model a post). */
  const sendCopied = copyWrite.mutateAsync;
  const copyPost = useCallback((modelSlug: string) => {
    const post = report.posts.find((one) => one.modelSlug === modelSlug) ?? null;
    const text = post?.text ?? "";
    // The posts are the newest version's: the copy is of that one.
    const version = report.latest?.version ?? null;
    if (post === null || text === "") {
      toast("Поста пока нет: он появится, когда отчёт учтён");
      return;
    }
    const ok = () => {
      // Two models: two messages. «Отчётность» (the ledger's reader) takes one model from a message, never a second.
      toast(report.posts.length > 1 ? `Пост ${post.modelName} скопирован: отправьте его в «Отчётность» отдельным сообщением` : "Пост скопирован, вставьте его в «Отчётность»");
      // Hub remembers the copy of this model's post, of the version it was (its own write: never the phase's press on
      // its way). A mark that failed is said apart: the text is copied all the same.
      // On rows its answer says what the ledger has seen: the board waits for both.
      const letGo = holdRows("report");
      sendCopied({ op: "postCopied", model: modelSlug, version }).catch(() => {
        toast("Пост скопирован, но Hub не отметил копию: нажмите «Скопировать пост» ещё раз");
      }).finally(letGo);
    };
    const refused = () => toast("Не получилось скопировать: браузер не дал доступ к буферу");
    const here = () => void copyHere(text).then((done) => (done ? ok() : refused()));
    if (transport) void transport.copy(text).then((done) => (done ? ok() : here()));
    else here();
  }, [report.posts, report.latest, toast, transport, sendCopied]);

  /** Add a «нет в Hub» row to the report. */
  const addSighting = (row: Row) => {
    if (row.sighting === null) return;
    setLit([row.key]);
    void run({ op: "sighting", sightingId: row.sighting.id }, "Добавлено в отчёт");
  };

  // ── the sale game ──
  /** The row's line as the board has it; undefined — the board was not read of Workboard's rows. */
  const lineHashOf = (row: Row) => report.lineHashes?.[String(row.transactionId)];
  /** «Отдать…» / «Другая доля…»: the form under the row, the colleague chosen when there is one. */
  const openGive = (row: Row, toUserId: number | null = null) => {
    const recipients = row.game?.recipients ?? [];
    setMenu(null);
    setAsk(null);
    setDisputeOpen(null);
    setAppealOpen(null);
    setSelected(row.key);
    setGive((one) => (one?.key === row.key && toUserId === null ? null
      : { key: row.key, toUserId: toUserId ?? (recipients.length === 1 ? recipients[0]!.userId : null), lineHash: lineHashOf(row) }));
  };
  /**
   * `delta` whole percents of the whole sale to the colleague: «Всю» and «Пополам» of one's own sale in a draft are the
   * draft's words (Hub's «Отдать», «Пополам»); anything else is a move that takes effect at once, with «Отменить» in its
   * toast while the move may still be taken back. Shares that changed meanwhile (409 `stale`, `line_changed`) are said in
   * the form itself.
   */
  const sendGive = async (row: Row, toUserId: number, delta: number): Promise<"ok" | "stale" | "failed"> => {
    const game = row.game;
    if (game === undefined || row.transactionId === null) return "failed";
    const name = game.recipients.find((one) => one.userId === toUserId)?.forms;
    const transactionId = row.transactionId;
    let stale = false;
    const local = (reason: string | undefined) => {
      stale = reason === "stale" || reason === "line_changed";
      if (stale) setGive((one) => one && { ...one, lineHash: null });
      return stale;
    };
    let ok: boolean;
    if (isDraftWord(board, row, delta)) {
      ok = await runHeld({ op: "line", transactionId, body: delta === 100 ? { statement: "give", toUserId } : { statement: "share", shareWithUserId: toUserId } },
        delta === 100 ? `Записано: продажа ${name?.gen ?? "коллеги"}` : `Записано пополам с ${name?.ins ?? "коллегой"}`, local);
    } else {
      const target = giveTarget(game, toUserId, delta);
      if (target === null) return "failed";
      const expectedLineHash = give?.lineHash === null ? lineHashOf(row) : give?.lineHash;
      ok = await runHeld({ op: "move", transactionId, expectedDecisionId: game.decisionId, expectedLineHash, shares: target.shares }, (answer) => {
        const fresh = boardOfAnswer(answer);
        const now = fresh === null ? null : allRows(fresh).find((one) => one.transactionId === transactionId) ?? null;
        const words = `Отдали ${name?.dat ?? "коллеге"} ${delta}%`;
        const decisionId = now?.game?.decisionId ?? null;
        if (now === null || decisionId === null || !canGame(now, "withdraw")) return words;
        // «Отменить» undoes the move it names, never one made since: the board read anew decides, Hub checks it again.
        toast(words, { label: "Отменить", undo: true, run: () => {
          const current = rowByKey(boardRef.current, now.key);
          if (current?.game?.decisionId === decisionId && canGame(current, "withdraw")) withdraw(current);
          else toast("Передача уже изменилась: отменить её отсюда нельзя");
        } });
        return null;
      }, local);
    }
    if (ok) {
      setGive(null);
      focusRow(row.key);
      return "ok";
    }
    return stale ? "stale" : "failed";
  };
  /**
   * «Не моя» / «В общак» on a counted line; in a draft «Не моя» of a share a colleague's move gave is the draft's word (the
   * move undone). A share that keeps a part of the person's own by the rule goes back without leaving the report.
   */
  const gameWord = (row: Row, word: "not_mine" | "pot" | "mine") => {
    if (row.game === undefined || row.transactionId === null) return;
    setMenu(null);
    const transactionId = row.transactionId;
    const decisionId = row.game.decisionId;
    // A share someone gave the person goes back to whoever gave it, a part of their own by the rule or not.
    const owners = decisionId !== null && lineOfGame(row.game) === 3;
    const done = word === "pot" ? `В общак: решит ${deciderOf(board, row).words}`
      : word === "mine" ? "Доля снова ваша"
        : owners ? "Отказались: владелец узнает"
          : decisionId !== null ? "Доля вернулась тому, кто отдал" : "Убрано из отчёта";
    if (board.phase === "draft") {
      // The draft's own word on the line: «не моё», or back to the rule's (the owner's share taken back).
      void run({ op: "line", transactionId, body: word === "mine" ? { statement: null } : { statement: "not_mine", ...(owners ? {} : { expectedDecisionId: decisionId }) } }, done);
      return;
    }
    if (word === "mine") return;
    void run({ op: "move", transactionId, expectedDecisionId: decisionId, expectedLineHash: lineHashOf(row), word }, done);
  };
  /** «Отменить ход» of one's own move: the move the board shows (`expectedDecisionId`), never one made since. */
  const withdraw = (row: Row) => {
    if (row.transactionId === null) return;
    setMenu(null);
    void run({ op: "unmove", transactionId: row.transactionId, expectedDecisionId: row.game?.decisionId ?? null }, "Передача отменена: продажа как была");
  };
  /** «Открыть спор» / «Оспорить у владельца»: the line of why is the person's choice; the toast says where it went. */
  const sendDispute = async (row: Row, note: string) => {
    if (row.transactionId === null) return false;
    const transactionId = row.transactionId;
    const ok = await runHeld({ op: "dispute", transactionId, note: note.trim() === "" ? null : note.trim() }, (answer) => {
      const fresh = boardOfAnswer(answer);
      const words = fresh === null ? "" : allRows(fresh).find((one) => one.transactionId === transactionId)?.reasonWords ?? "";
      return words === "" ? "Спор открыт" : `Спор открыт: ${words}`;
    });
    if (ok) {
      setDisputeOpen(null);
      focusRow(row.key);
    }
    return ok;
  };
  /** «Не согласен: владельцу»: Gengar's decision the board shows goes to the decider, with the person's line of why. */
  const sendAppeal = async (row: Row, note: string) => {
    if (row.transactionId === null || row.game === undefined) return false;
    const transactionId = row.transactionId;
    const ok = await runHeld({ op: "appeal", transactionId, expectedDecisionId: row.game.decisionId, note: note.trim() === "" ? null : note.trim() }, (answer) => {
      const fresh = boardOfAnswer(answer);
      const words = fresh === null ? "" : allRows(fresh).find((one) => one.transactionId === transactionId)?.reasonWords ?? "";
      return words === "" ? "Отправлено решающему" : `Отправлено: ${words}`;
    });
    if (ok) {
      setAppealOpen(null);
      focusRow(row.key);
    }
    return ok;
  };

  return {
    board, report, host, own, preview, editing, pending, pressed, seenMills, mainRef,
    menu, menuRow, setMenu, panel, setPanel, ask, setAsk, edit, noteDraft, noteShown, cancelNote, beforeOpen, setBeforeOpen,
    lit, selected, setSelected, miss,
    toastText, toast, run, show, showLater, showMany, reveal,
    commitNote, openNote, unask, apply, tick, sendAsk, answer, find, findsNull, collapse, submit, confirm, reopen, openFind, copyPost, addSighting,
    give, setGive, openGive, sendGive, gameWord, withdraw, disputeOpen, setDisputeOpen, sendDispute, appealOpen, setAppealOpen, sendAppeal, goOpenShift, paidOf, railOpen, setRailOpen,
    holdToast, pressToast, memoFlushes, saveComment, flushMemos, leave,
  };
}

export type BoardApi = ReturnType<typeof useBoard>;

/** The focus back on a row (a field of it closed by Esc): the keys go on from it. */
export function focusRow(key: string) {
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`)?.focus({ preventScroll: true }));
}

/** The person's own comment of a row: a line of why already said. */
const personNote = (row: Row) => (row.note?.by === "person" ? row.note.text : null);

/** Until when Gengar answers the dispute a claim's answer opened (`claim.arbiterUntil`); null — the decider's. */
function arbiterUntilOf(answer: unknown): string | null {
  if (typeof answer !== "object" || answer === null || !("claim" in answer)) return null;
  return (answer as { claim: { arbiterUntil?: string | null } | null }).claim?.arbiterUntil ?? null;
}

/** The board a write's answer carries (the fresh report), if it does. */
function boardOfAnswer(answer: unknown): Board | null {
  if (typeof answer !== "object" || answer === null || !("board" in answer)) return null;
  return (answer as { board: Board | null }).board ?? null;
}

export function reducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

async function copyHere(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // the clipboard was refused: the old way below
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.cssText = "position:fixed;left:-999px;top:0";
  document.body.appendChild(area);
  area.select();
  let done: boolean;
  try {
    done = document.execCommand("copy");
  } catch {
    done = false;
  }
  area.remove();
  return done;
}
