import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { platformWord } from "@agency_hub_core/look/words";
import { useScreenShown } from "@agency_hub_core/ui";
import { stickOf } from "./floating";
import { CommentText, Memos } from "./Memo";
import { Coupon, Receipt } from "./Receipt";
import { Ico } from "./icons";
import { bareRows, byModel, checkClock, fanOf, gengarFoundRows, offShiftOf, salesCount, signed, usd } from "./model";
import { reducedMotion, type BoardApi } from "./useBoard";
import { checksOf, noticesOf, pressLineOf, sumLabelOf, type RailLine } from "./words";

/**
 * The rail beside the pages, its own card: the total and count («было …» after a change), Hub's and Gengar's check,
 * what wants a look, the pages (a press goes to one; the one in view is marked), the comment for the next shift, and at
 * the bottom the ONE press of the phase with the line of what it signs. While the report is edited the comment is a
 * field over the press (the hand-in takes it), never below a laptop's fold; else its text in the body. Counted, it is
 * the report's receipt.
 */
export function Rail({ api }: { api: BoardApi }) {
  const { board, own, preview, editing } = api;
  const counted = board.phase === "counted";
  const notices = <Lines api={api} kind="notices" lines={noticesOf(board, api.report, own && !preview)} />;
  const body = useRef<HTMLDivElement>(null);
  const over = useOverflow(body);
  return (
    <aside className={`rail${api.railOpen ? " is-open" : ""}`} aria-label="Итог смены" id="rail">
      <div className={`rail-b${over ? " is-over" : ""}`} ref={body}>
        {/* Counted, what waits for the person comes before the receipt: on a laptop the receipt fills the rail. */}
        {counted && notices}
        {counted ? <Receipt api={api} /> : <Sum api={api} />}
        {counted && own && !preview && <Coupon api={api} />}
        {!preview && <Lines api={api} kind="checks" lines={checksOf(board, own)} clock={board.phase === "checking" ? board.candidate?.madeAt : undefined} />}
        {preview && (
          <div className="blk nts"><div className="nt"><Ico name="clock" /><span className="t">Сдача смены здесь ещё не включена. Отчёт по-прежнему собирает Генгар по /smena, а вы отправляете его в «Отчётность». Здесь видно, как его посчитает Hub.</span></div></div>
        )}
        {!counted && notices}
        {!counted && <Pages api={api} />}
        {!editing && <CommentText report={api.report} />}
      </div>
      <Foot api={api} />
    </aside>
  );
}

/** The rail's body overflows and is not scrolled to its end: its bottom fades (`.is-over`). */
function useOverflow(ref: RefObject<HTMLElement | null>): boolean {
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const check = () => setOver(box.scrollHeight - box.scrollTop - box.clientHeight > 2);
    box.addEventListener("scroll", check, { passive: true });
    // The box's size and each part's in it; the parts change with the phase (one comes, one goes): watched again then.
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    const watch = () => {
      sizes?.disconnect();
      sizes?.observe(box);
      for (const part of Array.from(box.children)) sizes?.observe(part);
      check();
    };
    watch();
    const parts = typeof MutationObserver === "undefined" ? null : new MutationObserver(watch);
    parts?.observe(box, { childList: true });
    return () => {
      box.removeEventListener("scroll", check);
      sizes?.disconnect();
      parts?.disconnect();
    };
  }, [ref]);
  return over;
}

/**
 * The total and the count, then «было …» after a change with what it moved and the way to Gengar's edits on one line
 * («18 продаж · было $477.40 (−$16.00) · Посмотреть правки»); «Ещё» while the draft is edited.
 */
function Sum({ api }: { api: BoardApi }) {
  const { board, own } = api;
  const total = board.totals.nowMills;
  // «Было»: Hub's (a correction, Gengar's edits), or what the person saw when «Подтверждаю» was refused as changed.
  const was = api.seenMills ?? board.totals.wasMills;
  const changed = was !== null && was !== total;
  const edits = board.phase === "confirm" ? gengarFoundRows(board) : [];
  return (
    <div className="sum">
      <div className="sum-l">
        <span>{sumLabelOf(board, own)}</span>
        {api.editing && (
          <button type="button" className="more" data-panel="more" aria-haspopup="menu" aria-expanded={api.panel === "more"}
            onClick={() => api.setPanel(api.panel === "more" ? null : "more")}>Ещё</button>
        )}
      </div>
      <div className="sum-v">{usd(total)}</div>
      <div className="sum-s">
        {salesCount(board.totals.count)}
        {changed && <> · было <s>{usd(was)}</s> ({signed(total - was)})</>}
        {changed && edits.length > 0 && <> · <button type="button" className="lk" onClick={() => api.showMany(edits.map((row) => row.key))}>Посмотреть правки</button></>}
      </div>
    </div>
  );
}

/** Lines of the rail (words.ts): the check (with its clock while it runs) or what wants a look. */
function Lines({ api, kind, lines, clock }: { api: BoardApi; kind: "checks" | "notices"; lines: RailLine[]; clock?: string | undefined }) {
  const bare = useRef(0);
  if (lines.length === 0 && clock === undefined) return null;
  const go = (one: RailLine): ReactNode => {
    if (one.bare) {
      return (
        <button type="button" className="lk" onClick={() => {
          const rows = bareRows(api.board);
          const row = rows[bare.current++ % rows.length];
          if (row === undefined) return;
          void api.commitNote().then(() => {
            api.openNote(row.key, "");
            api.show(row.key);
          });
        }}>{one.link}</button>
      );
    }
    if (one.rows.length === 0) return null;
    if (one.together || one.link !== null) {
      return <button type="button" className="lk" onClick={() => (one.together ? api.showMany(one.rows.map((row) => row.key)) : api.show(one.rows[0]!.key))}>{one.link}</button>;
    }
    return <span className="lks">{one.rows.map((row) => <button type="button" className="lk" key={row.key} onClick={() => api.show(row.key)}>{fanOf(row)}</button>)}</span>;
  };
  const checks = kind === "checks";
  return (
    <div className={`blk${checks ? "" : " nts"}`}>
      {checks ? (
        <ul className="chk">
          {lines.map((one) => (
            <li className={one.tone ? `is-${one.tone}` : undefined} key={one.key}>
              {one.mark === "spin" ? <i className="spin" /> : <Ico name={one.mark} />}
              <span>{one.text}{one.small !== null && <small>{one.small}</small>}{go(one)}</span>
            </li>
          ))}
        </ul>
      ) : lines.map((one) => (
        <div className={`nt${one.tone === "wait" ? " is-wait" : ""}`} key={one.key}>
          {one.mark === "spin" ? <i className="spin" /> : <Ico name={one.mark} />}
          <span className="t">{one.text}{" "}{go(one)}</span>
        </div>
      ))}
      {clock !== undefined && <CheckClock madeAt={clock} />}
    </div>
  );
}

/** The check's ten minutes: how long since the hand-in. */
function CheckClock({ madeAt }: { madeAt: string }) {
  const [now, setNow] = useState(() => Date.now());
  const shown = useScreenShown();
  useEffect(() => {
    if (!shown) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [shown]);
  const time = checkClock(madeAt, now);
  return (
    <>
      <div className="prog" role="progressbar" aria-label="Проверка" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(time.part * 100)}>
        <i style={{ transform: `translateX(${(time.part - 1) * 100}%)` }} />
      </div>
      <div className="timer"><span>{time.elapsed}</span><span>до {time.limit}</span></div>
    </>
  );
}

/** «Страницы»: each page's sum; a press scrolls to its card, the card in view is marked. «Не в смене: …» under them. */
function Pages({ api }: { api: BoardApi }) {
  const { board } = api;
  const current = usePageInView(api);
  const off = offShiftOf(board);
  return (
    <div className="blk">
      <div className="blk-h">Страницы</div>
      <ul className="bk">
        {byModel(board.columns).map((group) => [
          group.model === null ? null : <li className="bk-m" key={`m-${group.model}`}>{group.model}</li>,
          ...group.columns.map((column) => (
            <li key={column.pageLabel}>
              <button type="button" className={column.pageLabel === current.label ? "is-on" : undefined} aria-current={column.pageLabel === current.label ? "location" : undefined}
                onClick={() => current.go(column.pageLabel)}>
                <span className="n">{column.pageLabel}</span><span className="p">{platformWord(column.platform)}</span>
                <span className={`v${column.sumMills === 0 ? " is-zero" : ""}`}>{usd(column.sumMills)}</span>
              </button>
            </li>
          )),
        ])}
      </ul>
      {off !== "" && <div className="offs">{off}</div>}
    </div>
  );
}

/** The page whose card is in view in the list, and the way to scroll to one (the marker waits for the scroll). */
function usePageInView(api: BoardApi) {
  const first = api.board.columns[0]?.pageLabel ?? null;
  const [label, setLabel] = useState(first);
  const hold = useRef(0);
  useEffect(() => {
    const main = api.mainRef.current;
    if (!main) return;
    let frame = 0;
    const spy = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (Date.now() < hold.current) return;
        const sections = [...main.querySelectorAll<HTMLElement>("[data-page]")];
        if (sections.length === 0) return;
        const top = main.getBoundingClientRect().top + 24 + stickOf(main);
        let now = sections[0]!.dataset.page ?? null;
        for (const section of sections) if (section.getBoundingClientRect().top <= top) now = section.dataset.page ?? now;
        if (main.scrollTop > 4 && main.scrollTop + main.clientHeight >= main.scrollHeight - 2) now = sections.at(-1)!.dataset.page ?? now;
        setLabel(now);
      });
    };
    main.addEventListener("scroll", spy, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      main.removeEventListener("scroll", spy);
    };
  }, [api.mainRef]);
  const go = (page: string) => {
    const main = api.mainRef.current;
    const section = main?.querySelector<HTMLElement>(`[data-page="${CSS.escape(page)}"]`);
    if (!main || !section) return;
    setLabel(page);
    hold.current = Date.now() + 900;
    const top = section.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop;
    main.scrollTo({ top: Math.max(0, top - 4 - stickOf(main)), behavior: reducedMotion() ? "auto" : "smooth" });
  };
  return { label, go };
}

interface Press { label: string; busy: string | null; disabled: boolean; run: () => void }

/**
 * The ONE press of the phase, shared by the rail and its narrow summary (`RailBar`): what it says and does; `busy` — what
 * it says while it is on its way, the saves before it included.
 */
export function pressOf(api: BoardApi): Press | null {
  const { board, own, preview, pending, pressed } = api;
  if (!own || preview) return null;
  if (board.phase === "draft") return { label: "Сдать смену", busy: pressed === "submit" ? "Сдаём…" : null, disabled: pending, run: () => void api.submit() };
  // The check runs: nothing to press yet (its progress and clock say how long), no pale press that cannot be pressed.
  // «Подтверждаю $461.40»: the sum it signs on the press itself.
  if (board.phase === "confirm") {
    return { label: `Подтверждаю ${usd(board.totals.nowMills)}`, busy: pressed === "confirm" ? "Подтверждаем…" : null, disabled: pending || !board.canConfirm || board.candidate === null, run: () => void api.confirm() };
  }
  return null;
}

/**
 * The phase's press as a button. On its way it keeps its place, size and colour under the spinner and the word of what it
 * does; it is not disabled then (the board takes no second press by itself), so the focus stays on it.
 */
export function PhasePress({ press, size }: { press: Press; size: "wide" | "sm" }) {
  const busy = press.busy !== null;
  return (
    <button type="button" className={`btn btn--main btn--${size}`} disabled={press.disabled && !busy} aria-busy={busy || undefined} onClick={press.run}>
      <span className="btn-l">{press.label}</span>
      {busy && <span className="btn-w"><i className="spin" />{press.busy}</span>}
    </button>
  );
}

/** «Добавить в текущую смену» (the going one) or «…в открытую смену» (closed, its report a draft); null — no open shift. */
export function addWordsOf(api: BoardApi): string | null {
  const target = api.board.openShiftId ?? null;
  if (target === null) return null;
  return api.board.otherShifts?.find((one) => one.shiftId === target)?.ongoing === true ? "Добавить в текущую смену" : "Добавить в открытую смену";
}

/**
 * The rail's bottom: the ONE press of the phase, the line of what it signs, «?» with the keys, and the quiet ways on one
 * line under it («Вернуть в черновик», «Не вижу продажу»; counted: the open shift to add a sale in). A press never waits
 * for the comment's save to let go of the mouse: it saves it first itself.
 */
function Foot({ api }: { api: BoardApi }) {
  const { board, report, own, preview, pending, host } = api;
  const phasePress = pressOf(api);
  let press: ReactNode = phasePress === null ? null : <PhasePress press={phasePress} size="wide" />;
  if (own && !preview && board.phase === "counted") {
    // A counted report is closed (the sale game): the post to copy, nothing to reopen; a row changes one at a time.
    const copiedOf = (slug: string) => board.post?.models.find((model) => model.modelSlug === slug)?.copiedAt != null;
    press = (
      <>
        {report.posts.map((one) => {
          // One button per model of the shift: «Отчётность» takes one post per model, never two joined.
          const copied = copiedOf(one.modelSlug);
          const two = report.posts.length > 1;
          const label = copied ? two ? `Пост ${one.modelName} скопирован` : "Пост скопирован" : two ? `Скопировать пост: ${one.modelName}` : "Скопировать пост";
          return (
            <button key={one.modelSlug} type="button" className={`btn ${copied ? "btn--sec" : "btn--main"} btn--wide`} title={copied ? "Скопировать ещё раз" : undefined}
              onClick={() => api.copyPost(one.modelSlug)}>
              <Ico name={copied ? "check" : "copy"} size={15} />{label}
            </button>
          );
        })}
      </>
    );
  }
  const mine = own && !preview;
  const add = mine && board.phase === "counted" ? addWordsOf(api) : null;
  const line = pressLineOf(board, report, { own, preview, host });
  // «Вернуть в черновик» on its way, the saves before it included: neither quiet way is pressed again.
  const held = pending || api.pressed === "reopen";
  return (
    <div className="rail-f">
      {api.editing && <Memos api={api} />}
      {press}
      {/* The line of what the press signs stands right under it (the approved board); the quiet ways come after. */}
      <div className="fl">
        <span>{line}</span>
        <button type="button" className="kq" data-panel="keys" aria-label="Клавиши" title="Клавиши" aria-expanded={api.panel === "keys"}
          onClick={() => api.setPanel(api.panel === "keys" ? null : "keys")}>?</button>
      </div>
      {mine && (board.phase === "draft" || board.phase === "confirm") && (
        <div className="rail-sub">
          {board.phase === "confirm" && <button type="button" className="lk is-quiet" disabled={held} onClick={() => void api.reopen()}>Вернуть в черновик</button>}
          <button type="button" className="lk is-quiet" disabled={held} onClick={() => void api.openFind()}>Не вижу продажу</button>
        </div>
      )}
      {mine && board.phase === "counted" && (add !== null
        // A counted report is closed: a sale it misses is added in the person's open shift (no «!dayPaid»: it goes there).
        ? <div className="rail-sub"><button type="button" className="lk is-quiet" disabled={pending} onClick={() => void api.openFind()}>{add}</button></div>
        : <div className="rail-q">Не видите продажу? Добавите её, когда откроете смену</div>)}
    </div>
  );
}
