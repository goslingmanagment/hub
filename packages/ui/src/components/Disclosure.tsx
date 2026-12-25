import { ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cx } from "./cx.js";

/**
 * Something folded until asked for: «Как это считается» (where a number comes
 * from), «Подробнее» (technical details), a slow block. A real <details>: the
 * browser keeps it accessible and it opens with the keyboard.
 */
export function Disclosure({ summary = "Как это считается", hint, children, defaultOpen, open, onOpenChange, lazy = false, id, size = "sm", className }: {
  summary?: ReactNode;
  /** Quiet words after the summary: «3 смены». */
  hint?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  /** Controlled. */
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** The body is built at the first opening: a table, a chart, a read of its own. */
  lazy?: boolean;
  /** An anchor of the address: `#authors`. */
  id?: string | undefined;
  /** `sm`: 14 px grey (help, details); `md`: 15 px, a folded block of a screen. */
  size?: "sm" | "md";
  className?: string;
}) {
  const shown = open ?? defaultOpen;
  const [opened, setOpened] = useState(shown === true);
  return (
    <details
      id={id}
      className={cx("ui-disclosure", size === "md" && "ui-disclosure--md", className)}
      open={shown}
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
        onOpenChange?.(event.currentTarget.open);
      }}
    >
      <summary>
        <ChevronRight size={16} strokeWidth={2} aria-hidden className="ui-disclosure__chevron" />
        {summary}
        {hint !== undefined && <span className="ui-disclosure__hint">{hint}</span>}
      </summary>
      <div className="ui-disclosure__body">{(!lazy || opened || shown) && children}</div>
    </details>
  );
}
