import { useEffect, useRef } from "react";
import { canTick, hasDoor, rowByKey } from "./model";
import { focusRow, type BoardApi } from "./useBoard";

/**
 * The board's keys: J/K and the arrows move between sales, Space ticks, Enter opens «чья» (the draft's menu or the
 * sale's card), C the comment, O shows the sale on the site (in the frame), ⌘Enter / Ctrl+Enter hands in or confirms,
 * ⌘Z / Ctrl+Z takes back the move the toast names while it is up, «?» the list. Space, Enter and C act on the sale the
 * focus stands on (its row), never on one chosen before: elsewhere Space scrolls. While a menu, a window or the keys are
 * open they keep the keys (their Esc closes them: `useDismiss`). Inside a row's form (its chips, its buttons, its field)
 * no key of the board acts but Esc. Esc closes one thing at a time, in the order of `ESC`; with nothing open it
 * collapses the frame.
 */
export function useBoardKeys(api: BoardApi): void {
  const ref = useRef(api);
  ref.current = api;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const api = ref.current;
      if (event.defaultPrevented || api.menu !== null || api.panel !== null) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const typing = target?.closest("input, textarea, select, [contenteditable='true']") != null;
      if (event.key === "Escape") {
        event.preventDefault();
        if (typing) {
          target!.blur();
          return;
        }
        const open = ESC.find((one) => one.open(api));
        if (open !== undefined) open.close(api);
        else if (api.host === "frame") api.collapse();
        return;
      }
      if (typing || target?.closest(".form") != null) return;
      // ⌘Z undoes; ⌘⇧Z (redo) is not undo.
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.code === "KeyZ") {
        if (api.pressToast(true)) event.preventDefault();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        if (api.editing) void api.submit();
        else if (api.own && !api.preview && api.board.phase === "confirm" && api.board.canConfirm) void api.confirm();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "?") {
        event.preventDefault();
        api.setPanel("keys");
        return;
      }
      // The sale the focus stands on: its row, or something inside it other than its own presses.
      const onRow = target?.closest<HTMLElement>("[data-row]") ?? null;
      const onControl = target !== onRow && target?.closest("button, a") != null;
      const row = onRow?.dataset.row === undefined ? null : rowByKey(api.board, onRow.dataset.row);
      switch (event.code) {
        case "KeyJ": case "ArrowDown":
          event.preventDefault();
          move(api, 1);
          return;
        case "KeyK": case "ArrowUp":
          event.preventDefault();
          move(api, -1);
          return;
        case "Space":
          if (onControl || row === null || !canTick(api.board, row, api.preview)) return;
          event.preventDefault();
          // A held Space repeats: one tick a press, never a row flipped back and forth.
          if (!event.repeat) void api.tick(row);
          return;
        case "Enter":
          if (onControl || row === null || !hasDoor(api.board, row, api.own, api.preview)) return;
          event.preventDefault();
          api.setMenu(row.key);
          return;
        case "KeyC":
          if (row === null || !row.canNote || api.preview) return;
          event.preventDefault();
          api.openNote(row.key);
          return;
        case "KeyO":
          if (row === null || api.host !== "frame") return;
          event.preventDefault();
          api.find(row);
          return;
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}

/** What Esc closes, one at a time and in this order; the focus goes back to the row the thing stood under. */
const ESC: ReadonlyArray<{ open: (api: BoardApi) => boolean; close: (api: BoardApi) => void }> = [
  { open: (api) => api.edit !== null, close: (api) => api.cancelNote() },
  { open: (api) => api.ask !== null, close: (api) => { const key = api.ask!.key; api.setAsk(null); focusRow(key); } },
  { open: (api) => api.refuse !== null, close: (api) => { const key = api.refuse!.key; api.setRefuse(null); focusRow(key); } },
  { open: (api) => api.give !== null, close: (api) => { const key = api.give!.key; api.setGive(null); focusRow(key); } },
  { open: (api) => api.disputeOpen !== null, close: (api) => { const key = api.disputeOpen!; api.setDisputeOpen(null); focusRow(key); } },
  { open: (api) => api.appealOpen !== null, close: (api) => { const key = api.appealOpen!; api.setAppealOpen(null); focusRow(key); } },
];

/** The focus to the next or the previous sale in the list (an open fold's ones too), scrolled only as far as needed. */
function move(api: BoardApi, step: 1 | -1) {
  const rows = [...(api.mainRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])];
  if (rows.length === 0) return;
  const at = rows.findIndex((one) => one.dataset.row === api.selected);
  const next = rows[at < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + step))]!;
  const key = next.dataset.row ?? "";
  focusRow(key);
  api.setSelected(key);
  api.reveal(key, "near");
}
