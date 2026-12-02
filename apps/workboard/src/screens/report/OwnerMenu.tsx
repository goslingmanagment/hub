import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import { useDismiss, useFocusScope } from "@agency_hub_core/ui";
import { useFloating } from "./floating";
import { Ico } from "./icons";
import { canGame, lineOfGame, myPercentOf, ownerMenu, type MenuItem, type Row } from "./model";
import { Holders, ShareBar } from "./Shares";
import type { BoardApi } from "./useBoard";

/**
 * The menu «Чья продажа» of a draft under a row's pill: the shares when a move split them, the plain words with their
 * short consequence, the colleagues as a matrix «пополам / отдать» (each named once; one's own move with a colleague
 * marked «сейчас 70/30» beside the name), «Другая доля…» under them (any part, at once), «Отменить ход» of one's own
 * move and a decision's why, and a footer that spells out the hovered or focused word in full. Opaque, of a fixed width
 * that fits, inside the window, on the side chosen when it opens; it closes when its row scrolls away. The focus starts
 * on the row's word and goes back to the pill; the arrows move between the words, ← and → along a colleague's two.
 */
export function OwnerMenu({ api, row }: { api: BoardApi; row: Row }) {
  const ref = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const first = useRef<HTMLButtonElement | null>(null);
  const menu = useMemo(() => ownerMenu(api.board, row), [api.board, row]);
  const [foot, setFoot] = useState<string | null>(null);
  const { setMenu } = api;
  const close = useCallback(() => setMenu(null), [setMenu]);
  const anchorOf = useCallback(() => {
    anchor.current = document.querySelector<HTMLElement>(`[data-menu="${CSS.escape(row.key)}"]`);
    return anchor.current;
  }, [row.key]);
  useFloating(ref, anchorOf, "below", close);
  const inside = useMemo(() => [ref, anchor], []);
  useDismiss(true, close, inside, anchor);
  useFocusScope(ref, true, { initial: first });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const words = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"],[role="menuitem"]') ?? [])];
    const at = words.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      words[at < 0 ? 0 : (at + (event.key === "ArrowDown" ? 1 : words.length - 1)) % words.length]?.focus();
    } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && (document.activeElement as HTMLElement | null)?.classList.contains("rd")) {
      // Along a colleague's «пополам» and «отдать».
      event.preventDefault();
      const pair = [...(document.activeElement!.parentElement?.querySelectorAll<HTMLElement>(".rd") ?? [])];
      const here = pair.indexOf(document.activeElement as HTMLElement);
      pair[event.key === "ArrowRight" ? Math.min(pair.length - 1, here + 1) : Math.max(0, here - 1)]?.focus();
    }
  };
  // The footer follows the pointer and the focus (not the first focus the menu takes itself).
  const follow = (event: SyntheticEvent) => {
    if (event.type === "focus" && event.target === first.current && foot === null) return;
    const words = (event.target as Element).closest<HTMLElement>("[data-foot]")?.dataset.foot;
    if (words !== undefined) setFoot(words);
  };
  const pick = (item: MenuItem) => void api.apply(row, item.choice);
  // One's own move with one colleague stands: «сейчас 70/30» beside that colleague's name.
  const game = row.game;
  const shares = game?.shares.filter((share) => share.percent > 0) ?? [];
  const mine = game === undefined ? 0 : myPercentOf(game);
  const others = shares.filter((share) => !share.mine);
  const moveWith = game !== undefined && lineOfGame(game) === 1 && others.length === 1 ? others[0]! : null;
  const why = game?.why?.trim() ?? "";
  const on = (item: MenuItem) => item.choice.key === menu.currentKey;
  const starts = (item: MenuItem) => item.choice.key === (menu.currentKey ?? menu.items[0]?.choice.key);
  const own = (item: MenuItem) => (element: HTMLButtonElement | null) => {
    if (element !== null && starts(item)) first.current = element;
  };

  return (
    <div className="menu" ref={ref} role="menu" aria-label={`Чья продажа: ${menu.subject}`} tabIndex={-1} onKeyDown={onKeyDown} onPointerOver={follow} onFocus={follow}>
      <div className="mn-h"><b>Чья продажа</b> · {menu.subject}</div>
      {shares.length > 1 && <><ShareBar shares={shares} /><Holders shares={shares} /></>}
      {menu.items.map((item) => (
        <button type="button" key={item.choice.key} ref={own(item)} className={`mi${on(item) ? " is-on" : ""}`} role="menuitemradio" aria-checked={on(item)}
          data-foot={item.foot} onClick={() => pick(item)}>
          <span className="mi-c">{on(item) && <Ico name="check" size={15} />}</span>
          <span className="mi-t">{item.label}</span>
          {item.short !== "" && <span className="mi-h">{item.short}</span>}
        </button>
      ))}
      {menu.colleagues.length > 0 && (
        <>
          <div className="mn-sep" role="separator" />
          <div className="mg-h" aria-hidden="true"><span>Коллеги</span><span>пополам</span><span>отдать</span></div>
          {menu.colleagues.map((one) => (
            <div className="mg-r" role="group" aria-label={one.name} key={one.userId}>
              <span className="mg-n">{one.name}
                {moveWith?.userId === one.userId ? <small className="is-tint">сейчас {mine}/{100 - mine}</small> : one.note !== "" && <small>{one.note}</small>}
              </span>
              {[one.share, one.give].map((item, index) => (item === null ? <span key={index} /> : (
                <button type="button" key={item.choice.key} ref={own(item)} className={`rd${on(item) ? " is-on" : item.choice.key === menu.askedKey ? " is-wait" : ""}`}
                  role="menuitemradio" aria-checked={on(item)} aria-label={item.label} data-foot={item.foot} onClick={() => pick(item)}><i /></button>
              )))}
            </div>
          ))}
        </>
      )}
      {canGame(row, "give") && !api.paidOf(row) && (
        // The sale game: any part of one's own share to a colleague (70/30, 60/40, one's own %), at once.
        <>
          <div className="mn-sep" role="separator" />
          <button type="button" className="mi" role="menuitem" data-foot="Другая доля: поделить не пополам, 70/30, 60/40 или любой процент. Коллега увидит сразу."
            onClick={() => api.openGive(row, moveWith?.userId ?? null)}>
            <span className="mi-c" />
            <span className="mi-t">Другая доля…</span>
            <span className="mi-h">70/30, 60/40, любой %</span>
          </button>
        </>
      )}
      {canGame(row, "withdraw") && !api.paidOf(row) && (
        <>
          <div className="mn-sep" role="separator" />
          <button type="button" className="mi" role="menuitem" disabled={api.pending}
            data-foot={`Отменить передачу: продажа снова как была до неё${moveWith === null ? "" : `, ${moveWith.forms.nom} увидит сразу`}.`}
            onClick={() => api.withdraw(row)}>
            <span className="mi-c is-ic"><Ico name="back" size={15} /></span>
            <span className="mi-t">Отменить передачу</span>
            <span className="mi-h">вернётся как было</span>
          </button>
        </>
      )}
      {why !== "" && <div className="mn-q is-final"><div className="q-t">{why}</div></div>}
      <div className="mn-f" aria-live="polite">
        {foot ?? (moveWith !== null && canGame(row, "withdraw")
          ? `Сейчас ${mine}/${100 - mine} с ${moveWith.forms.ins}: вы передали, ${moveWith.forms.nom} уже видит. Изменить долю: «Другая доля…».`
          : menu.foot)}
      </div>
    </div>
  );
}
