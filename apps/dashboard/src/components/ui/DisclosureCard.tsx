import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

/**
 * A card whose header opens and closes its body: the secondary blocks of a screen
 * (jobs, journal, «Подробно по сменам»). The body stays mounted while closed, so its
 * state (a draft, a pending review) survives a collapse.
 */
export function DisclosureCard({ title, description, meta, defaultOpen = false, open: wantedOpen, onOpenChange, headingId, children }: {
  title: ReactNode;
  description?: ReactNode | undefined;
  /** Short text or a badge shown on the right of the header. */
  meta?: ReactNode | undefined;
  defaultOpen?: boolean | undefined;
  /** Opened and closed by the screen; without it the card keeps its own state. */
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  headingId?: string | undefined;
  children: ReactNode;
}) {
  const [ownOpen, setOwnOpen] = useState(defaultOpen);
  return (
    <details
      className="ui-card group"
      open={wantedOpen ?? ownOpen}
      onToggle={(event) => {
        setOwnOpen(event.currentTarget.open);
        onOpenChange?.(event.currentTarget.open);
      }}
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-lg px-6 py-4 hover:bg-hover-soft group-open:rounded-b-none group-open:border-b group-open:border-line [&::-webkit-details-marker]:hidden">
        <div className="min-w-0">
          <h3 id={headingId} className="ui-card__title">{title}</h3>
          {description && <p className="ui-card__desc">{description}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {meta && <span className="hidden text-14 text-ink-2 sm:inline">{meta}</span>}
          <ChevronDown size={18} aria-hidden="true" className="text-ink-3 transition-transform group-open:rotate-180" />
        </div>
      </summary>
      {children}
    </details>
  );
}
