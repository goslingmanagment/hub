import type { ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import "./icon-row.css";

export type Tone = "good" | "accent" | "blue" | "purple" | "warn" | "quiet";

/** An icon on a square of its tone. */
export function IconTile({ icon: Icon, tone = "quiet", small = false }: { icon: LucideIcon; tone?: Tone; small?: boolean }) {
  return (
    <span aria-hidden className={`wb-icon-tile tone-${tone}`} data-small={small || undefined}>
      <Icon size={small ? 16 : 19} />
    </span>
  );
}

/** A row that opens something: what it is, a quiet line under it, a word at its end. */
export function IconRow({ icon, tone, small, title, sub, aside, onClick }: {
  icon: LucideIcon;
  tone?: Tone;
  small?: boolean;
  title: ReactNode;
  sub?: ReactNode;
  aside?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button type="button" className="wb-row" onClick={onClick}>
      <IconTile icon={icon} tone={tone} small={small} />
      <span className="wb-row__words">
        <b>{title}</b>
        {sub && <small>{sub}</small>}
      </span>
      {aside != null && <span className="wb-row__aside">{aside}</span>}
      <ChevronRight className="wb-row__go" size={16} />
    </button>
  );
}
