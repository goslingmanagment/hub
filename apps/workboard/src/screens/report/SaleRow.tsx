import { saleReversalBadge } from "@agency_hub_core/ui";
import { Ico } from "./icons";
import { RowUnder } from "./RowUnder";
import {
  amountOf,
  canTick,
  clock,
  fanOf,
  hasDoor,
  hasMenu,
  isLost,
  noteOf,
  pillOf,
  reasonOf,
  rowTitleOf,
  tickLook,
  wantsNote,
  type Row,
} from "./model";
import type { BoardApi } from "./useBoard";

/**
 * One sale as a row of its page's card: the tick, the time, the site's own words and the fan, the «чья» pill, the
 * amount, the comment icon; line 2 is the sale's number on the site and the reason when it says something. Under it:
 * what stands on the sale (RowUnder).
 */
export function SaleRow({ api, row }: { api: BoardApi; row: Row }) {
  const { board, preview, host, own } = api;
  const fansly = row.platform === "fansly";
  const time = clock(row.occurredAt);
  // A sale with no number in Hub («Нет в Hub») is looked for only by an extension that finds it by the site's id
  // (`find-null`): one before it hangs on such a sale.
  const findable = host === "frame" && (row.transactionId !== null || api.findsNull);
  const findTitle = fansly ? `Показать на Fansly, номер ${row.platformRef ?? ""}` : "Показать в выписке ChatSpace";
  const reason = reasonOf(board, row);
  const reversal = row.reversal ? saleReversalBadge(row.reversal) : null;
  const amount = amountOf(row);
  const noteShown = noteOf(row) !== null;
  const cls = ["row"];
  // A form open under the row: the row and its form read as one block (no hairlines, no marker of the keys).
  const open = api.ask?.key === row.key || api.edit === row.key || api.refuse?.key === row.key || api.give?.key === row.key || api.disputeOpen === row.key || api.appealOpen === row.key;
  if (!row.ticked) cls.push("is-off");
  if (row.before !== null) cls.push("is-before");
  if (api.lit.includes(row.key)) cls.push("is-hl");
  if (api.selected === row.key && !open) cls.push("is-sel");
  if (open) cls.push("is-open");
  // A counted report takes no comment: no column for its press (the description gets the room).
  const noteColumn = board.phase !== "counted";
  return (
    // The keys move the focus from row to row (J, K, the arrows): a focused row is the one they act on.
    <div className={cls.join(" ")} data-row={row.key} tabIndex={-1} onFocus={() => api.setSelected(row.key)}>
      <Tick api={api} row={row} />
      {fansly || !findable
        ? <span className="tm">{time}</span>
        : <button type="button" className="tm is-find" title={findTitle} onClick={() => api.find(row)}>{time}</button>}
      <div className="ds">
        <div className="l1" title={rowTitleOf(row)}>{row.siteWords} <b>{fanOf(row)}</b></div>
        {(row.refLabel !== null || reason !== null || reversal !== null) && (
          <div className="l2">
            {row.refLabel !== null && (findable
              ? <button type="button" className="ref" title={findTitle} onClick={() => api.find(row)}>{row.refLabel}</button>
              : <span className="ref is-plain" title={row.platformRef ?? undefined}>{row.refLabel}</span>)}
            {reason !== null && (
              // No break before the reason's first word: line 2 flows as text, never leaving a «·» alone at a line's end.
              <span className={`why${reason.tone === "plain" ? "" : ` is-${reason.tone}`}`}>{row.refLabel !== null ? " · " : ""}{reason.text}</span>
            )}
            {reversal !== null && (
              <span className={`rev-tag is-${reversal.tone}`}>{row.refLabel !== null || reason !== null ? " · " : ""}{reversal.text}</span>
            )}
          </div>
        )}
      </div>
      <div className="ow">
        {own && !preview && isLost(row) && board.phase === "draft" && (
          <button type="button" className="btn btn--sec btn--xs" disabled={api.pending} onClick={() => api.addSighting(row)}><Ico name="plus" size={13} />Добавить</button>
        )}
        <OwnerPill api={api} row={row} />
      </div>
      <div className="am" title={amount.title ?? undefined}>
        <div className="am1">{amount.main}</div>
        {amount.sub !== null && <div className="am2">{amount.sub}</div>}
      </div>
      {noteColumn && (
        <div className="cmc">
          {row.canNote && !preview && !noteShown && api.edit !== row.key && (
            <button type="button" className={`cm${wantsNote(row) ? " is-ask" : ""}`} aria-label="Комментарий к продаже"
              title={wantsNote(row) ? "Продажа от $30: напишите пару слов" : "Комментарий"}
              onClick={() => api.openNote(row.key)}><Ico name="note" size={17} /></button>
          )}
        </div>
      )}
      <RowUnder api={api} row={row} />
    </div>
  );
}

function Tick({ api, row }: { api: BoardApi; row: Row }) {
  const look = tickLook(row);
  if (look === "none") return <span className="ck is-none" aria-hidden="true" />;
  // A counted report ticks nothing any more: a sale in it keeps a quiet ✓, one outside it no box at all.
  const done = api.board.phase === "counted";
  if (look === "x") return done ? <span className="ck is-done" aria-hidden="true" /> : <span className="ck is-x" title="Пока не в отчёте" aria-hidden="true" />;
  const cls = look === "mix" ? " is-mix" : look === "on" ? " is-on" : "";
  const inner = look === "mix" ? <Ico name="dash" size={13} /> : look === "on" ? <Ico name="tick" size={14} /> : null;
  const checked = look === "mix" ? "mixed" as const : look === "on";
  const label = `${row.siteWords} ${fanOf(row)}, ${clock(row.occurredAt)}`;
  if (!canTick(api.board, row, api.preview)) {
    return <span className={`ck${done && look !== "mix" ? " is-done" : cls}`} role="checkbox" aria-checked={checked} aria-disabled="true" aria-label={label}>{inner}</span>;
  }
  const tip = look === "mix" ? "Ждём ответа. Нажмите, чтобы отменить вопрос"
    : row.ask?.taken === true ? `${row.ask.want.kind === "share" ? "Записано пополам" : "Записано вам"}. Снять галочку: вернуть ${row.ask.toUser?.forms.dat ?? "по правилу"}`
      : look === "on" ? "В вашем отчёте. Снять галочку" : "Не в отчёте. Поставить галочку";
  return (
    <button type="button" className={`ck${cls}`} role="checkbox" aria-checked={checked} aria-label={label} title={tip} onClick={() => void api.tick(row)}>
      {inner}
    </button>
  );
}

/**
 * «чья»: a stamp of two weights («60/40» and «с Севой»), the line's mark before it; a button while it opens something
 * (`hasDoor`: the draft's menu, or the sale's card), else a quiet word. Its name says what it shows and whose sale it is.
 */
function OwnerPill({ api, row }: { api: BoardApi; row: Row }) {
  const pill = pillOf(api.board, row);
  if (pill === null) return null;
  const cls = `pill is-${pill.tone}${pill.hidden ? " is-hid" : ""}`;
  const inner = (
    <>
      {pill.icon !== null && <span className="pl-i"><Ico name={pill.icon} size={12} /></span>}
      <span className="pl-h">{pill.head}</span>
      {pill.tail !== "" && <span className="pl-tail">{pill.tail}</span>}
    </>
  );
  const title = pill.title ?? pill.text;
  if (!hasDoor(api.board, row, api.own, api.preview)) return pill.hidden ? null : <span className={cls} title={title}>{inner}</span>;
  const open = api.menu === row.key;
  const menu = hasMenu(api.board, row, api.preview) && api.board.phase === "draft";
  return (
    <button type="button" className={cls} data-menu={row.key} aria-haspopup={menu ? "menu" : "dialog"} aria-expanded={open} title={title}
      aria-label={`${pill.text}: чья продажа ${fanOf(row)}, ${clock(row.occurredAt)}`}
      onClick={() => {
        api.setPanel(null);
        api.setSelected(row.key);
        api.setMenu(open ? null : row.key);
      }}>
      {inner}<span className="pl-cv"><Ico name="chev" size={12} /></span>
    </button>
  );
}
