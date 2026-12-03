import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { SHIFT_REPORT_QUICK_WORDS, SHIFT_REPORT_TAKE_REASONS } from "@agency_hub_core/contracts";
import { GengarCard } from "./GengarCard";
import { Ico } from "./icons";
import {
  canGame, deciderOf, giveChips, giveInput, giveTarget, isDraftWord, myPercentOf, noteOf, previewMills, roundedToCent, usd, whyFormOf, type Row,
} from "./model";
import { focusRow, type AskOpen, type BoardApi, type GiveOpen } from "./useBoard";
import { stripsOf, type StripAct } from "./words";

/**
 * What stands under a row, inside its card (the slot `.ux`, in this order: the strips, Gengar's card, its «Не согласен»,
 * the sale game's forms): the site's «not found», the form of why, the strips of a question, a take and a colleague's
 * word, Gengar's card, «Отдать…» and the dispute's form, the comment (its form or its line). What the person may do with
 * a sale is in its card (the stamp), never a row of presses here. A sale of the shift before shows only its comment
 * (the next shift reads it). The text being typed is the field's own.
 */
export function RowUnder({ api, row }: { api: BoardApi; row: Row }) {
  const parts: ReactNode[] = [];
  if (row.before === null) {
    if (api.miss !== null && api.miss.key === row.key) parts.push(<div className="miss" key="miss">{api.miss.words}</div>);
    if (api.ask?.key === row.key) parts.push(<AskForm api={api} row={row} ask={api.ask} key={`ask-${api.ask.choice.key}`} />);
    for (const strip of stripsOf(api.board, row, { own: api.own, editing: api.editing })) {
      parts.push(
        <div className={`strip is-${strip.tone}`} key={strip.key}>
          <Ico name={strip.mark} />
          <span className="t">{strip.lead !== null && <b>{strip.lead}</b>}{strip.text}</span>
          {strip.acts.length > 0 && <span className="acts">{strip.acts.map((act) => <StripPress api={api} row={row} act={act} key={act} />)}</span>}
        </div>,
      );
    }
    if (row.proposal !== null && row.proposal.kind === "owner_change" && (api.board.phase === "confirm" || row.proposal.state === "late")) {
      parts.push(<GengarCard api={api} row={row} card={row.proposal} key="card" />);
    }
    if (api.refuse?.key === row.key) parts.push(<RefuseForm api={api} row={row} key="refuse" />);
    // The sale game's forms, opened from the card of the sale or the draft's menu.
    // Another colleague named from the menu while the form is open: the form starts again for them.
    if (api.give?.key === row.key && row.game !== undefined) parts.push(<GiveForm api={api} row={row} open={api.give} key={`give-${api.give.toUserId ?? ""}`} />);
    if (api.disputeOpen === row.key) parts.push(<DisputeForm api={api} row={row} key="dispute" />);
    if (api.appealOpen === row.key && row.game !== undefined) parts.push(<AppealForm api={api} row={row} key="appeal" />);
  }
  const note = noteOf(row);
  if (api.edit === row.key) parts.push(<NoteForm api={api} key="note" />);
  else if (note !== null) parts.push(<NoteLine api={api} row={row} note={note} key="note" />);
  return parts.length > 0 ? <div className="ux">{parts}</div> : null;
}

const STRIP_PRESS: Record<StripAct, string> = { unask: "Отменить", understood: "Понятно", agree: "Согласен", disagree: "Не согласен" };

/**
 * «Отдать…»: whole percents OF THE WHOLE SALE (1 … the person's own), one field the chips write into (a typed number
 * drops the chip), the colleague when there is a choice, the bar and «было → станет» of every holder, live (a wrong
 * number dims them, never hides them: nothing jumps), the press with the money it moves. «Всю» and «Пополам» of one's
 * own sale in a draft are the draft's words; anything else is a move at once. Shares changed meanwhile: said here.
 * Compact: the colleague beside the title, the chips beside the field, what happens beside the press.
 */
function GiveForm({ api, row, open }: { api: BoardApi; row: Row; open: GiveOpen }) {
  const game = row.game!;
  const mine = myPercentOf(game);
  const among = (userId: number | null) => (userId !== null && game.recipients.some((one) => one.userId === userId) ? userId : null);
  // To whom, set when the form opens: the one the menu named, else the colleague who already holds a part, else the first.
  // The one picked is never swapped for another: gone from the list when the board is read again, the form asks again.
  const [picked, setTo] = useState<number | null>(() => among(open.toUserId)
    ?? game.recipients.find((one) => game.shares.some((share) => share.userId === one.userId && share.percent > 0))?.userId
    ?? game.recipients[0]?.userId ?? null);
  const to = among(picked);
  const gone = picked !== null && to === null;
  const [raw, setRaw] = useState("");
  const [chip, setChip] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const { setGive } = api;
  // Nothing to give any more (the board changed under the form, the day turned out paid): it closes.
  const can = canGame(row, "give") && !api.paidOf(row);
  useEffect(() => {
    if (!can) setGive(null);
  }, [can, setGive]);
  const person = game.recipients.find((one) => one.userId === to) ?? null;
  const input = giveInput(raw, mine);
  const target = to === null || input.n === null ? null : giveTarget(game, to, input.n);
  const after = target === null ? null : previewMills(row.netMills, target.shares);
  const millsBefore = (userId: number) => game.shares.find((share) => share.userId === userId)?.mills ?? 0;
  // What the colleague gets, as the press shows it.
  const gain = after === null || to === null ? null : roundedToCent(after.get(to) ?? 0) - roundedToCent(millsBefore(to));
  // A part that comes out as $0.00 on the press or in the lines is too small, whatever its mills: a holder left with
  // $0.00, or a gain shown as $0.00 (a $0.20 sale at 50/50 plus 1%: 98 and 102 mills, both $0.10).
  const zero = after !== null && ([...after.values()].some((mills) => roundedToCent(mills) === 0) || (gain !== null && gain <= 0));
  const error = input.error ?? (zero ? "Сумма слишком мала: такая доля выйдет в $0.00" : null);
  const ok = target !== null && !zero;
  const n = ok ? input.n! : null;
  const draftWord = ok && isDraftWord(api.board, row, n);
  const dat = person?.forms.dat ?? "коллеге";
  const mineMills = game.shares.filter((share) => share.mine).reduce((sum, share) => sum + share.mills, 0);
  const delta = ok ? gain ?? 0 : 0;
  // Every holder before and after: the person (all their logins), the colleagues, the one it goes to.
  const holders = [
    { id: "me", name: "Вы", swatch: "s-me", before: mine, after: n === null ? null : mine - n,
      mills: after === null ? null : game.shares.filter((share) => share.mine).reduce((sum, share) => sum + (after.get(share.userId) ?? 0), 0) },
    ...game.shares.filter((share) => !share.mine && share.percent > 0).map((share) => ({
      id: String(share.userId), name: share.forms.nom, swatch: share.userId === to ? "s-to" : "s-3", before: share.percent,
      after: n === null ? null : share.percent + (share.userId === to ? n : 0), mills: after === null ? null : after.get(share.userId) ?? 0,
    })),
    ...(to === null || game.shares.some((share) => share.userId === to && share.percent > 0) ? [] : [{
      id: String(to), name: person?.forms.nom ?? "", swatch: "s-to", before: 0, after: n, mills: after === null ? null : after.get(to) ?? 0,
    }]),
  ];
  const thirds = game.shares.filter((share) => !share.mine && share.userId !== to).reduce((sum, share) => sum + share.percent, 0);
  const toBefore = to === null ? 0 : game.shares.find((share) => share.userId === to)?.percent ?? 0;
  const bar = { me: mine - (n ?? 0), go: n ?? 0, to: toBefore, o: thirds };
  const hint = gone ? "Выберите, кому отдать: этого коллеги больше нет в списке." : error ?? (n === null ? (mine === 1 ? "Можно отдать только 1% продажи." : `Сколько процентов всей продажи отдать: от 1 до ${mine}.`)
    : draftWord ? (n === 50 ? `Запишется в черновик: ${person?.forms.nom ?? "коллега"} увидит, что продажа пополам.` : `Запишется в черновик: продажа целиком ${dat}, ${person?.forms.nom ?? "коллега"} увидит это сразу.`)
      : `${person?.forms.nom ?? "Коллега"} увидит сразу. Пока доля не попала в отчёт коллеги, передачу можно отменить.`);
  const label = !ok || to === null ? `Отдать ${dat} ?%` : draftWord ? (n === 50 ? "Записать пополам" : `Записать ${dat}`) : `Отдать ${dat} ${n}% · ${usd(delta)}`;
  const cancel = () => {
    setGive(null);
    focusRow(row.key);
  };
  const send = () => {
    if (!ok || to === null || person === null || n === null || api.pending) return;
    setStale(false);
    void api.sendGive(row, to, n).then((result) => {
      if (result === "stale") setStale(true);
    });
  };
  const hintId = `give-hint-${row.key}`;
  const fieldId = `give-n-${row.key}`;
  return (
    <div className="form gv" role="group" aria-label="Отдать часть продажи">
      <div className="gv-top">
        <div className="gv-h"><b>Отдать часть продажи</b><span>у вас {mine}%, {usd(mineMills)}</span></div>
        {(game.recipients.length > 1 || gone) && (
          <div className="gv-r">
            <span className="gv-l">Кому</span>
            <div className="seg2" role="group" aria-label="Кому">
              {game.recipients.map((one) => {
                const holds = game.shares.find((share) => share.userId === one.userId)?.percent ?? 0;
                return (
                  <button type="button" key={one.userId} aria-pressed={to === one.userId} onClick={() => setTo(one.userId)}>
                    {one.forms.dat}{holds > 0 && <small> · {holds}%</small>}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
      {stale && <div className="gv-stale" role="alert">Пока вы смотрели, доли изменились. Проверьте и отдайте снова.</div>}
      <div className="gv-pick">
        <div className="qw gv-chips">
          {mine >= 100 && <span className="qw-l">вам / {dat}:</span>}
          {giveChips(mine).map((one) => (
            <button type="button" key={one.label} className={chip === one.label ? "is-on" : undefined} aria-pressed={chip === one.label}
              onClick={() => { setRaw(String(one.give)); setChip(one.label); }}>{one.label}</button>
          ))}
        </div>
        <div className="gv-in">
          <label htmlFor={fieldId}>Отдать <span>{dat}</span></label>
          <input id={fieldId} className={`fld is-pct${input.error !== null || zero ? " is-bad" : ""}`} inputMode="numeric" autoComplete="off" spellCheck={false}
            value={raw} aria-invalid={error !== null} aria-describedby={hintId} ref={focusField}
            onChange={(event) => { setRaw(event.target.value); setChip(null); }}
            onKeyDown={(event) => onField(event, send, cancel)} />
          <span className="gv-u">% продажи</span>
        </div>
      </div>
      <div className={`sb is-8 gv-sb${ok ? "" : " is-dim"}`} aria-hidden="true">
        {(["me", "go", "to", "o"] as const).map((part) => (
          <i key={part} className={`${part === "me" ? "s-me" : part === "go" ? "s-go" : part === "to" ? "s-to" : "s-3"}${bar[part] === 0 ? " z" : ""}`} style={{ flexGrow: bar[part] }} />
        ))}
      </div>
      <div className={`lg${ok ? "" : " is-dim"}`}>
        {holders.map((one) => {
          const same = ok && one.after === one.before;
          const tone = ok ? (same ? " is-same" : " is-ch") : "";
          return [
            <span className={`nm${same ? " is-same" : ""}`} key={`${one.id}-n`}><i className={one.swatch} />{one.name}</span>,
            <span className={`r${same ? " is-same" : ""}`} key={`${one.id}-b`}>{one.before}%</span>,
            <span className="ar" key={`${one.id}-a`}>→</span>,
            <span className={`l now${tone}`} key={`${one.id}-p`}>{ok && one.after !== null ? `${one.after}%` : "?%"}</span>,
            <span className={`r now${tone}`} key={`${one.id}-m`}>{ok && one.mills !== null ? usd(one.mills) : "?"}</span>,
          ];
        })}
      </div>
      <div className="gv-f">
        <div className={`gv-hint${error !== null || gone ? " is-bad" : ""}`} id={hintId}>{hint}</div>
        <button type="button" className="btn btn--quiet btn--sm" onClick={cancel}>Отмена</button>
        <button type="button" className="btn btn--main btn--sm is-live" disabled={!ok || to === null || person === null || api.pending} onClick={send}>{label}</button>
      </div>
    </div>
  );
}

/**
 * «Открыть спор» / «Оспорить у владельца»: a line of why if the person wants. Nobody is sent to the decider for what a
 * move settles: where the person may give their share, the form says so first (owner, 2026-12-02).
 */
function DisputeForm({ api, row }: { api: BoardApi; row: Row }) {
  const [text, setText] = useState("");
  const id = `dispute-${row.key}`;
  const paid = api.paidOf(row);
  const cancel = () => {
    api.setDisputeOpen(null);
    focusRow(row.key);
  };
  const send = () => {
    if (!api.pending) void api.sendDispute(row, text);
  };
  return (
    <div className="form">
      <label htmlFor={id}>{paid ? "Почему оспариваете" : "Почему вы не согласны"}</label>
      <textarea className="fld" id={id} ref={focusField} rows={3} value={text} placeholder="Например: фан писал мне, вторую часть видео продала я" maxLength={300}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => onField(event, send, cancel)} />
      <div className="hint">
        {paid ? "День выплачен: спор уйдёт владельцу. До его решения выплата и доли не меняются."
          : canGame(row, "give") ? "Если договорились в чате, долю можно просто передать через «Отдать…» без спора. До решения доли не меняются."
            : "До решения доли не меняются. Кто разбирает, видно в строке продажи."}
      </div>
      <div className="form-r">
        <span className="grow" />
        <button type="button" className="btn btn--quiet btn--sm" onClick={cancel}>Отмена</button>
        <button type="button" className="btn btn--main btn--sm" disabled={api.pending} onClick={send}>{paid ? "Оспорить" : "Открыть спор"}</button>
      </div>
    </div>
  );
}

/** «Не согласен: владельцу» on Gengar's decision: a short line of why; the decider sees it with his decision. */
function AppealForm({ api, row }: { api: BoardApi; row: Row }) {
  const [text, setText] = useState("");
  const id = `appeal-${row.key}`;
  const decider = deciderOf(api.board, row);
  const { setAppealOpen } = api;
  // Nothing to appeal any more (the decision changed under the form, the day turned out paid): it closes.
  const can = canGame(row, "appeal") && !api.paidOf(row);
  useEffect(() => {
    if (!can) setAppealOpen(null);
  }, [can, setAppealOpen]);
  const cancel = () => {
    setAppealOpen(null);
    focusRow(row.key);
  };
  const send = () => {
    if (!api.pending) void api.sendAppeal(row, text);
  };
  return (
    <div className="form">
      <label htmlFor={id}>Почему не согласны</label>
      <textarea className="fld" id={id} ref={focusField} rows={2} value={text} placeholder="Например: фан писал мне, Генгар видел не весь чат" maxLength={300}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => onField(event, send, cancel)} />
      <div className="hint">{`Решение Генгара посмотрит ${decider.words}. До решения выплата по этой продаже ждёт у обоих.`}</div>
      <div className="form-r">
        <span className="grow" />
        <button type="button" className="btn btn--quiet btn--sm" onClick={cancel}>Отмена</button>
        <button type="button" className="btn btn--main btn--sm" disabled={api.pending} onClick={send}>Отправить</button>
      </div>
    </div>
  );
}

function StripPress({ api, row, act }: { api: BoardApi; row: Row; act: StripAct }) {
  if (act === "unask") return <button type="button" className="lk" disabled={api.pending} onClick={() => api.answer(row, act)}>{STRIP_PRESS[act]}</button>;
  return <button type="button" className="btn btn--sec btn--xs" disabled={api.pending} onClick={() => api.answer(row, act)}>{STRIP_PRESS[act]}</button>;
}

/** The one line of why a word takes: a question, «Моя», a word the decider decides. */
function AskForm({ api, row, ask }: { api: BoardApi; row: Row; ask: AskOpen }) {
  const [text, setText] = useState(ask.initial);
  const words = whyFormOf(api.board, row, ask.choice);
  const id = `ask-${row.key}`;
  const cancel = () => {
    api.setAsk(null);
    focusRow(row.key);
  };
  return (
    <div className="form">
      <label htmlFor={id}>{words.label}</label>
      <div className="form-r">
        <input className="fld" id={id} ref={focusField} value={text} placeholder="Одной строкой" autoComplete="off" maxLength={300}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => onField(event, () => {
            if (text.trim() !== "" && !api.pending) void api.sendAsk(text);
          }, cancel)} />
      </div>
      <div className="form-r">
        {words.reasons && <QuickWords words={SHIFT_REPORT_TAKE_REASONS} text={text} onText={setText} />}
        <span className="grow" />
        <button type="button" className="btn btn--quiet btn--sm" onClick={cancel}>Отмена</button>
        <button type="button" className="btn btn--main btn--sm" disabled={text.trim() === "" || api.pending} onClick={() => void api.sendAsk(text)}>{words.send}</button>
      </div>
      <div className="hint">{words.hint}</div>
    </div>
  );
}

/** «Не согласен» with Gengar's card: why, in one line, for whoever decides the sale. */
function RefuseForm({ api, row }: { api: BoardApi; row: Row }) {
  const [text, setText] = useState("");
  const id = `refuse-${row.key}`;
  const cancel = () => {
    api.setRefuse(null);
    focusRow(row.key);
  };
  return (
    <div className="form">
      <label htmlFor={id}>Почему вы не согласны?</label>
      <div className="form-r">
        <input className="fld" id={id} ref={focusField} value={text} placeholder="Одной строкой" autoComplete="off" maxLength={300}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => onField(event, () => {
            if (text.trim() !== "" && !api.pending) void api.sendRefuse(text);
          }, cancel)} />
        <button type="button" className="btn btn--quiet btn--sm" onClick={cancel}>Отмена</button>
        <button type="button" className="btn btn--main btn--sm" disabled={text.trim() === "" || api.pending} onClick={() => void api.sendRefuse(text)}>Не согласен</button>
      </div>
      <div className="hint">Решит {deciderOf(api.board, row).words}: Генгар предложил, вы объясните.</div>
    </div>
  );
}

/** A sale's comment being written: Enter saves, Esc leaves (the focus back on its row); the quick words append. */
function NoteForm({ api }: { api: BoardApi }) {
  const [text, setText] = useState(api.noteDraft.current);
  const change = (value: string) => {
    setText(value);
    api.noteDraft.current = value;
  };
  const save = () => void api.commitNote();
  return (
    <div className="form">
      <textarea className="fld" ref={focusField} rows={2} value={text} placeholder="Комментарий к продаже" maxLength={300} aria-label="Комментарий к продаже"
        onChange={(event) => change(event.target.value)}
        onKeyDown={(event) => onField(event, save, api.cancelNote)} />
      <div className="form-r">
        <QuickWords words={SHIFT_REPORT_QUICK_WORDS} text={text} onText={change} />
        <span className="grow" />
        <button type="button" className="btn btn--quiet btn--sm" onClick={api.cancelNote}>Отмена</button>
        <button type="button" className="btn btn--main btn--sm" onClick={save}>Сохранить</button>
      </div>
    </div>
  );
}

/** A row's saved comment: the person's, someone else's (named), or Gengar's; a press edits it. */
function NoteLine({ api, row, note }: { api: BoardApi; row: Row; note: NonNullable<ReturnType<typeof noteOf>> }) {
  const body = (
    <>
      <Ico name="note" size={15} />
      <span className="t">{note.text}{note.by !== null && <span className="by"> {note.by}</span>}</span>
    </>
  );
  return row.canNote && !api.preview
    ? <button type="button" className="note" title="Изменить комментарий" onClick={() => api.openNote(row.key)}>{body}</button>
    : <div className="note">{body}</div>;
}

function QuickWords({ words, text, onText }: { words: readonly string[]; text: string; onText: (text: string) => void }) {
  return (
    <div className="qw">
      {words.map((word) => (
        <button type="button" key={word} onMouseDown={(event) => event.preventDefault()} onClick={() => {
          const was = text.replace(/[\s,]+$/, "");
          onText(was ? `${was}, ${word}` : word);
        }}>{word}</button>
      ))}
    </div>
  );
}

/**
 * A field that opens takes the focus, the caret at its end. A frame later: a menu that closed in the same press gives
 * the focus back to its pill first, and the field takes it after.
 */
function focusField(element: HTMLInputElement | HTMLTextAreaElement | null) {
  if (!element) return;
  requestAnimationFrame(() => {
    if (!element.isConnected || document.activeElement === element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  });
}

/** Enter saves a field (Shift+Enter is a new line of a comment; a held Enter saves once), Esc leaves it. */
function onField(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>, save: () => void, cancel: () => void) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancel();
  } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
    event.preventDefault();
    if (!event.repeat) save();
  }
}
