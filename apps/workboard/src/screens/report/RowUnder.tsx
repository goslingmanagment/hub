import { useState, type KeyboardEvent, type ReactNode } from "react";
import { SHIFT_REPORT_QUICK_WORDS, SHIFT_REPORT_TAKE_REASONS } from "@agency_hub_core/contracts";
import { GengarCard } from "./GengarCard";
import { Ico } from "./icons";
import { GIVE_CHIPS, deciderOf, draftWordsGive, giveTarget, myPercentOf, noteOf, previewMills, usd, whyFormOf, type Row } from "./model";
import { focusRow, type AskOpen, type BoardApi, type GiveOpen } from "./useBoard";
import { gameBarOf, stripsOf, type GameBar, type StripAct } from "./words";

/**
 * What stands under a row, inside its card: the site's «not found», the form of why, the strips of a question, a take
 * and a colleague's word, Gengar's card and its «Не согласен», the comment (its form or its line). A sale of the shift
 * before shows only its comment (the next shift reads it). The text being typed is the field's own.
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
    // The sale game: what the person may do with the row now, and its forms.
    const bar = gameBarOf(api.board, row, { own: api.own, preview: api.preview });
    if (bar !== null) parts.push(<GameLine api={api} row={row} bar={bar} key="game" />);
    if (api.whyOpen === row.key && row.game?.why) parts.push(<div className="note gm-why" key="why"><span className="t">Почему: {row.game.why}</span></div>);
    if (api.give?.key === row.key) parts.push(<GiveForm api={api} row={row} open={api.give} key="give" />);
    if (api.disputeOpen === row.key) parts.push(<DisputeForm api={api} row={row} key="dispute" />);
  }
  const note = noteOf(row);
  if (api.edit === row.key) parts.push(<NoteForm api={api} key="note" />);
  else if (note !== null) parts.push(<NoteLine api={api} row={row} note={note} key="note" />);
  return parts.length > 0 ? <div className="ux">{parts}</div> : null;
}

const STRIP_PRESS: Record<StripAct, string> = { unask: "Отменить", understood: "Понятно", agree: "Согласен", disagree: "Не согласен" };

/** The row's presses of the sale game: «Отдать…», «Не моя», «В общак», «Спор», «Взять в текущую смену», «Отменить», «Почему». */
function GameLine({ api, row, bar }: { api: BoardApi; row: Row; bar: GameBar }) {
  const press = (act: GameBar["acts"][number]["act"]) => {
    switch (act) {
      case "give": api.openGive(row); return;
      case "not_mine": api.gameWord(row, "not_mine"); return;
      case "pot": api.gameWord(row, "pot"); return;
      case "take": api.goOpenShift(true); return;
      case "withdraw": api.withdraw(row); return;
      case "why": api.setWhyOpen(api.whyOpen === row.key ? null : row.key); return;
      case "dispute":
        api.setGive(null);
        api.setDisputeOpen(api.disputeOpen === row.key ? null : row.key);
    }
  };
  // Quiet small words under the row, not a wall of buttons: the board stays a list.
  const open = (act: GameBar["acts"][number]["act"]) => (act === "why" ? api.whyOpen === row.key : act === "give" ? api.give?.key === row.key
    : act === "dispute" ? api.disputeOpen === row.key : undefined);
  return (
    <div className="gm">
      {bar.lead !== null && <span className="gm-l">{bar.lead}</span>}
      {bar.acts.map((one) => (
        <button type="button" className="gm-a" key={one.act} disabled={api.pending && one.act !== "why"} aria-expanded={open(one.act)}
          onClick={() => press(one.act)}>{one.label}</button>
      ))}
    </div>
  );
}

/**
 * «Отдать…» / «Поделить…»: the colleague (when there is a choice), the part of the person's own share — 100%, 50/50,
 * 70/30, 60/40, or their own — and what each gets, live. «100%» and «50/50» of one's own sale in a draft are the draft's
 * words; anything else is a move: it takes effect at once.
 */
function GiveForm({ api, row, open }: { api: BoardApi; row: Row; open: GiveOpen }) {
  const game = row.game!;
  const [to, setTo] = useState<number | null>(open.toUserId);
  const [chip, setChip] = useState<number | null>(open.give);
  const [custom, setCustom] = useState(open.custom);
  const customPart = /^\d{1,2}$/.test(custom.trim()) ? Number(custom.trim()) : null;
  const part = customPart !== null && customPart >= 1 && customPart <= 99 ? customPart : chip;
  const target = to === null || part === null ? null : giveTarget(game, to, part);
  const preview = target === null ? null : previewMills(row.netMills, target.shares);
  const person = game.recipients.find((one) => one.userId === to) ?? null;
  const mine = myPercentOf(game);
  const words = draftWordsGive(api.board, row) && (part === 100 || part === 50) && customPart === null;
  const cancel = () => {
    api.setGive(null);
    focusRow(row.key);
  };
  const send = () => {
    if (to === null || part === null || target === null) return;
    void api.sendGive(row, to, part);
  };
  const mineAfter = target === null ? null : target.shares.filter((share) => game.shares.some((one) => one.mine && one.userId === share.userId)).reduce((sum, share) => sum + share.percent, 0);
  return (
    <div className="form gv">
      <label>{api.board.phase === "draft" ? "Поделить продажу" : "Отдать часть своей продажи"}{mine < 100 ? ` (ваша доля ${mine}%)` : ""}</label>
      {game.recipients.length > 1 && (
        <div className="form-r qw" role="group" aria-label="Кому">
          {game.recipients.map((one) => (
            <button type="button" key={one.userId} className={to === one.userId ? "is-on" : undefined} aria-pressed={to === one.userId} onClick={() => setTo(one.userId)}>{one.forms.dat}</button>
          ))}
        </div>
      )}
      <div className="form-r qw" role="group" aria-label="Сколько">
        {GIVE_CHIPS.map((one) => (
          <button type="button" key={one.key} className={customPart === null && chip === one.give ? "is-on" : undefined} aria-pressed={customPart === null && chip === one.give}
            onClick={() => { setChip(one.give); setCustom(""); }}>{one.label}</button>
        ))}
        <input className="fld is-pct" inputMode="numeric" placeholder="Свой %" aria-label="Свой процент, от 1 до 99" maxLength={2} value={custom}
          onChange={(event) => setCustom(event.target.value.replace(/\D/g, ""))}
          onKeyDown={(event) => onField(event, send, cancel)} />
      </div>
      {preview !== null && person !== null && target !== null && (
        <div className="gv-p">
          {person.forms.dat} {target.shares.find((share) => share.userId === person.userId)?.percent ?? target.delta}%: <b>{usd(preview.get(person.userId) ?? 0)}</b>
          {mineAfter !== null && mineAfter > 0 ? <> · вам {mineAfter}%: <b>{usd([...preview].filter(([userId]) => game.shares.some((one) => one.mine && one.userId === userId)).reduce((sum, [, mills]) => sum + mills, 0))}</b></> : null}
        </div>
      )}
      <div className="form-r">
        <span className="hint">{words ? `Продажа сразу станет ${part === 100 ? person?.forms.gen ?? "коллеги" : "пополам"}, ${person?.forms.nom ?? "коллега"} увидит.` : "Действует сразу."}</span>
        <span className="grow" />
        <button type="button" className="btn btn--quiet btn--sm" onClick={cancel}>Отмена</button>
        <button type="button" className="btn btn--main btn--sm" disabled={target === null || api.pending} onClick={send}>Отдать</button>
      </div>
    </div>
  );
}

/** «Спор» / «Оспорить у владельца»: a line of why if the person wants, for the decider. */
function DisputeForm({ api, row }: { api: BoardApi; row: Row }) {
  const [text, setText] = useState("");
  const id = `dispute-${row.key}`;
  const paid = row.game?.dayPaid === true;
  const cancel = () => {
    api.setDisputeOpen(null);
    focusRow(row.key);
  };
  return (
    <div className="form">
      <label htmlFor={id}>{paid ? "Почему оспариваете?" : "Почему вы не согласны?"}</label>
      <div className="form-r">
        <input className="fld" id={id} ref={focusField} value={text} placeholder="Одной строкой, по желанию" autoComplete="off" maxLength={300}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => onField(event, () => void api.sendDispute(row, text), cancel)} />
        <button type="button" className="btn btn--quiet btn--sm" onClick={cancel}>Отмена</button>
        <button type="button" className="btn btn--main btn--sm" disabled={api.pending} onClick={() => void api.sendDispute(row, text)}>{paid ? "Оспорить" : "Спор"}</button>
      </div>
      <div className="hint">Решит {paid ? "владелец" : deciderOf(api.board, row).words}. До решения продажа не меняется.</div>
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
          onKeyDown={(event) => onField(event, () => void api.sendAsk(text), cancel)} />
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
          onKeyDown={(event) => onField(event, () => void api.sendRefuse(text), cancel)} />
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

/** Enter saves a field (Shift+Enter is a new line of a comment), Esc leaves it. */
function onField(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>, save: () => void, cancel: () => void) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancel();
  } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
    event.preventDefault();
    save();
  }
}
