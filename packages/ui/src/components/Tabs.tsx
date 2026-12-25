import { useRef, type ReactNode } from "react";
import { NavLink, type To } from "react-router";
import { cx } from "./cx.js";
import { useGlide } from "./glide.js";

export interface TabItem {
  to: To;
  label: ReactNode;
  /** Only a queue's size, equal to the rows inside. */
  count?: number | undefined;
  /** Current only on this exact address, not below it. */
  end?: boolean;
  /** The pointer or the focus is on it: what it opens may be asked for before the press. */
  onAhead?: () => void;
}

/** A part the screen switches itself, with no path of its own: a button. */
export interface TabButton extends Pick<TabItem, "label" | "count" | "onAhead"> {
  current: boolean;
  onSelect: () => void;
}

/**
 * Sections of one screen, each with its own address (links), or parts it switches
 * itself (buttons). The current one is the text's colour with a 2 px ink line under it.
 */
export function Tabs({ items, label, className }: { items: readonly (TabItem | TabButton)[]; label: string; className?: string }) {
  const row = useRef<HTMLElement>(null);
  useGlide(row, "line", label);
  return (
    <nav ref={row} aria-label={label} className={cx("ui-tabs", className)}>
      {items.map((item, index) => {
        const words = (
          <>
            {item.label}
            {item.count !== undefined && item.count > 0 && <span className="ui-tab__count">{item.count.toLocaleString("ru-RU")}</span>}
          </>
        );
        return "to" in item ? (
          <NavLink key={index} to={item.to} end={item.end ?? false} className="ui-tab" onMouseEnter={item.onAhead} onFocus={item.onAhead}>{words}</NavLink>
        ) : (
          <button key={index} type="button" aria-pressed={item.current} className="ui-tab" onMouseEnter={item.onAhead} onFocus={item.onAhead} onClick={item.onSelect}>{words}</button>
        );
      })}
    </nav>
  );
}
