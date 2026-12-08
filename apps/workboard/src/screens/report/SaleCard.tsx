import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import { saleReversalBadge, useDismiss, useFocusScope } from "@agency_hub_core/ui";
import { useFloating } from "./floating";
import { Ico, type IconName } from "./icons";
import { fanOf, usd, type Row } from "./model";
import { Holders, ShareBar } from "./Shares";
import type { BoardApi } from "./useBoard";
import { cardItemsOf, cardQuoteOf, cardRestOf, type CardAct, type CardItem } from "./words";

const ICON: Record<CardAct, IconName> = { withdraw: "back", give: "people", not_mine: "dash", mine: "check", pot: "report", take: "plus", dispute: "pen", appeal: "pen" };

/**
 * The card of a sale (its «паспорт»), under the stamp of a counted report's row: its shares (the bar and the holders), a
 * dispute that waits, a decision's why (four lines, «Показать полностью» for a long one), the paid day, and what the
 * person may do with it (Hub's `game.actions`), the footer spelling out the hovered or focused press. A dialog that is
 * not modal; only its presses are a menu. It closes as the owner's menu does: its row scrolled away, Esc, a press outside.
 */
export function SaleCard({ api, row }: { api: BoardApi; row: Row }) {
  const ref = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const first = useRef<HTMLButtonElement | null>(null);
  const quoteRef = useRef<HTMLDivElement>(null);
  const game = row.game;
  const rowPaid = api.paidOf(row);
  const view = { dayPaid: rowPaid };
  const items = useMemo(() => cardItemsOf(api.board, row, { dayPaid: rowPaid }), [api.board, row, rowPaid]);
  const quote = cardQuoteOf(row);
  const [foot, setFoot] = useState<CardItem["foot"] | null>(null);
  const [full, setFull] = useState(false);
  const [long, setLong] = useState(false);
  const { setMenu } = api;
  const close = useCallback(() => setMenu(null), [setMenu]);
  const anchorOf = useCallback(() => {
    anchor.current = document.querySelector<HTMLElement>(`[data-menu="${CSS.escape(row.key)}"]`);
    return anchor.current;
  }, [row.key]);
  useFloating(ref, anchorOf, "below", close);
  const inside = useMemo(() => [ref, anchor], []);
  useDismiss(true, close, inside, anchor);
  useFocusScope(ref, true, { initial: items.length > 0 ? first : "box" });
  // «Показать полностью» only for a why longer than its four lines.
  useLayoutEffect(() => {
    const box = quoteRef.current;
    if (box !== null && !full) setLong(box.scrollHeight > box.clientHeight + 1);
  }, [quote?.text, full]);

  const press = (act: CardAct) => {
    switch (act) {
      case "withdraw": api.withdraw(row); return;
      case "give": api.openGive(row); return;
      case "not_mine": api.gameWord(row, "not_mine"); return;
      case "mine": api.gameWord(row, "mine"); return;
      case "pot": api.gameWord(row, "pot"); return;
      case "take":
        api.setMenu(null);
        api.goOpenShift(true);
        return;
      case "dispute":
        api.setMenu(null);
        api.setGive(null);
        api.setAppealOpen(null);
        api.setSelected(row.key);
        api.setDisputeOpen(row.key);
        return;
      case "appeal":
        api.setMenu(null);
        api.setGive(null);
        api.setDisputeOpen(null);
        api.setSelected(row.key);
        api.setAppealOpen(row.key);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const words = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    if (words.length === 0) return;
    event.preventDefault();
    const at = words.indexOf(document.activeElement as HTMLElement);
    words[at < 0 ? 0 : (at + (event.key === "ArrowDown" ? 1 : words.length - 1)) % words.length]?.focus();
  };
  // The footer follows the pointer and the focus (not the first focus the card takes itself).
  const follow = (event: SyntheticEvent) => {
    if (event.type === "focus" && event.target === first.current && foot === null) return;
    const act = (event.target as Element).closest<HTMLElement>("[data-act]")?.dataset.act;
    const item = items.find((one) => one.act === act);
    if (item !== undefined) setFoot(item.foot);
  };
  if (game === undefined) return null;
  const shares = game.shares.filter((share) => share.percent > 0);
  const reversal = row.reversal ? saleReversalBadge(row.reversal) : null;
  const head = `card-${row.key}`;
  const paid = rowPaid;
  return (
    <div className="menu" ref={ref} role="dialog" aria-labelledby={head} tabIndex={-1} onKeyDown={onKeyDown} onPointerOver={follow} onFocus={follow}>
      <div className="mn-h" id={head}><b>Чья продажа</b> · {fanOf(row)}, {usd(row.netMills)}</div>
      {reversal !== null && (
        <div className={`mn-q is-${reversal.tone === "neutral" ? "calm" : "wait"}`}>
          <div className="q-h">{reversal.text}</div>
          <div className="q-t">Сумма смены не меняется; вычет по чарджбэку идёт отдельной строкой в выплате.</div>
        </div>
      )}
      {shares.length > 1 && <ShareBar shares={shares} />}
      {shares.length > 0 && <Holders shares={shares} />}
      {game.disputed && (
        <div className="mn-q is-wait">
          <div className="q-h"><Ico name="clock" size={14} />{row.dispute?.appeal === true ? "Апелляция открыта" : "Спор открыт"}</div>
          <div className="q-t">{row.reasonWords === "" ? "" : `${row.reasonWords[0]!.toUpperCase()}${row.reasonWords.slice(1)}. `}До решения доли не меняются.</div>
        </div>
      )}
      {quote !== null && (
        <div className={`mn-q is-${quote.tone}${full ? " is-full" : ""}`}>
          <div className="q-h"><Ico name={quote.tone === "card" ? "spark" : "lock"} size={14} />{quote.by}</div>
          <div className="q-t" ref={quoteRef}>{quote.text}</div>
          {(long || full) && <button type="button" className="lk q-more" onClick={() => setFull(!full)}>{full ? "Свернуть" : "Показать полностью"}</button>}
        </div>
      )}
      {paid && <div className="mn-paid"><Ico name="lock" size={14} /><span>День выплачен: изменить продажу может только владелец.</span></div>}
      {items.length > 0 && (
        <div role="menu" aria-label="Действия с продажей">
          {items.map((item, index) => [
            (item.act === "dispute" || item.act === "appeal") && index > 0 ? <div className="mn-sep" role="separator" key="sep" /> : null,
            <button type="button" key={item.act} ref={index === 0 ? first : undefined} className="mi" role="menuitem" data-act={item.act}
              disabled={api.pending} onClick={() => press(item.act)}>
              <span className="mi-c is-ic"><Ico name={ICON[item.act]} size={15} /></span>
              <span className="mi-t">{item.label}</span>
              <span className="mi-h">{item.hint}</span>
            </button>,
          ])}
        </div>
      )}
      <div className="mn-f" aria-live="polite">{foot !== null ? <><b>{foot.lead}:</b> {foot.text}</> : cardRestOf(api.board, row, view)}</div>
    </div>
  );
}
