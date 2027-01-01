import { formatCount } from "@agency_hub_core/look/format";
import { useRef, type ReactNode } from "react";
import { cx } from "./cx.js";
import { useGlide } from "./glide.js";
import { Tooltip } from "./Tooltip.js";

export interface SegmentedOption<V extends string | number> {
  value: V;
  label: ReactNode;
  /** A quiet number after the words: how many rows this filter shows; or already written for the eye. */
  count?: number | string | undefined;
  disabled?: boolean | undefined;
  /** Said on hover and focus (the app's Tooltip, not the browser's): what this filter shows, why it is off. */
  hint?: ReactNode;
  /** The same as `hint` (kept for old calls). */
  title?: string | undefined;
}

/**
 * Two to five values of one filter of this list, all visible. Not for sections
 * (that is Tabs) and not for on/off. The picked one is raised on the track.
 */
export function Segmented<V extends string | number>({ options, value, pending, onChange, onAhead, label, size = "md", reselect, className }: {
  options: readonly SegmentedOption<V>[];
  /** Null: none is picked (a range of one's own beside the ready ones). */
  value: V | null;
  /** Announce the requested option while the selected one still describes the screen. */
  pending?: V | null;
  onChange: (value: V) => void;
  /** The pointer or the focus is on a value: what it shows may be asked for before the press. */
  onAhead?: (value: V) => void;
  /** Values that answer a press even when already picked (they open something). */
  reselect?: readonly V[];
  /** What the group chooses, for a screen reader: «Какие чаты». */
  label: string;
  size?: "sm" | "md";
  className?: string | undefined;
}) {
  const track = useRef<HTMLDivElement>(null);
  useGlide(track);
  return (
    <div ref={track} role="group" aria-label={label} className={cx("ui-seg", size === "sm" && "ui-seg--sm", className)}>
      {options.map((option) => {
        const button = (
          <button
            key={option.value}
            type="button"
            className="ui-seg__item"
            aria-busy={option.value === pending || undefined}
            aria-pressed={option.value === value}
            disabled={option.disabled}
            onMouseEnter={() => onAhead?.(option.value)}
            onFocus={() => onAhead?.(option.value)}
            onClick={() => {
              if (option.value !== value || reselect?.includes(option.value)) onChange(option.value);
            }}
          >
            {option.label}
            {option.count !== undefined && <span className="ui-seg__count">{typeof option.count === "number" ? formatCount(option.count) : option.count}</span>}
          </button>
        );
        const tip = option.hint ?? option.title;
        return tip === undefined || tip === null || tip === "" ? button : <Tooltip key={option.value} content={tip} side="bottom">{button}</Tooltip>;
      })}
    </div>
  );
}
