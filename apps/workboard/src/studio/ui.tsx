import { useRef, type ReactNode } from "react";
import { ChevronRight, CircleCheckBig, type LucideIcon } from "lucide-react";
import { useGlide } from "@agency_hub_core/ui";
import "./studio.css";
export type Tone = "mint" | "peach" | "blue" | "purple" | "amber" | "red" | "gray";
export function Glyph({ icon: Icon, tone = "gray", small = false }: { icon: LucideIcon; tone?: Tone; small?: boolean }) {
  return (
    <span aria-hidden className={"glyph " + tone + (small ? " small" : "")}>
      <Icon size={small ? 16 : 19} />
    </span>
  );
}
/** Keep a person's colour stable across tables and sort orders. */
export function Avatar({ name, className = "avatar", live }: { name: string; className?: string; live?: boolean }) {
  const swatch = Array.from(name).reduce((sum, ch) => (sum * 31 + ch.charCodeAt(0)) % 7, 0);
  return (
    <span aria-hidden className={className} data-initial={swatch}>
      {name.slice(0, 1).toUpperCase()}
      {live && <i className="dot mint" />}
    </span>
  );
}
export function Badge({ children, tone = "gray", dot = false }: { children: ReactNode; tone?: Tone; dot?: boolean }) {
  return (
    <span className={"badge " + tone}>
      {dot && <i className="dot" />}
      {children}
    </span>
  );
}
export function Head({ title, extra, after }: { title: ReactNode; extra?: ReactNode; after?: ReactNode }) {
  return (
    <div className="cardhead">
      <div className="row gap8">
        <h2>{title}</h2>
        {after}
      </div>
      {extra}
    </div>
  );
}
export function All({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button className="all" onClick={onClick}>
      {children}
      <ChevronRight size={15} />
    </button>
  );
}
export function Seg<T extends number | string>({
  label,
  value,
  opts,
  onChange,
}: {
  label: string;
  value: T;
  opts: readonly (readonly [T, ReactNode])[];
  onChange: (v: T) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  useGlide(track);
  return (
    <div ref={track} className="seg" role="group" aria-label={label}>
      {opts.map(([key, title]) => (
        <button key={key} aria-pressed={value === key} onClick={() => onChange(key)}>
          {title}
        </button>
      ))}
    </div>
  );
}
export function Tabs<T extends string>({
  items,
  active,
  onChange,
  label = "Вкладки",
}: {
  items: readonly (readonly [T, ReactNode])[];
  active: T;
  onChange: (k: T) => void;
  label?: string;
}) {
  const row = useRef<HTMLDivElement>(null);
  useGlide(row, "line");
  return (
    <div ref={row} className="rTabs" role="group" aria-label={label}>
      {items.map(([name, text]) => (
        <button key={name} onClick={() => onChange(name)} aria-pressed={name === active}>
          {text}
        </button>
      ))}
    </div>
  );
}
export function PageTitle({ title, sub, extra }: { title: string; sub?: ReactNode; extra?: ReactNode }) {
  return (
    <div className="intro">
      <div>
        <h1>{title}</h1>
        {sub && <div className="status">{sub}</div>}
      </div>
      {extra && <div className="actions">{extra}</div>}
    </div>
  );
}

/** Each journal entry remembers its own display options in browser history. No notes or content. */

export function Empty({ title, text }: { title: string; text?: string }) {
  return (
    <div className="empty">
      <CircleCheckBig size={28} />
      <strong>{title}</strong>
      {text && <p>{text}</p>}
    </div>
  );
}
export function Jump({
  icon: Icon = ChevronRight,
  title,
  sub,
  aside,
  tone = "gray",
  onClick,
  small,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  sub?: ReactNode;
  aside?: ReactNode;
  tone?: Tone;
  onClick: () => void;
  small?: boolean;
}) {
  return (
    <button className="listrow jump" onClick={onClick}>
      <Glyph icon={Icon} tone={tone} small={small} />
      <span className="itemtitle">
        <b>{title}</b>
        {sub && <small>{sub}</small>}
      </span>
      {aside != null && <span className="when">{aside}</span>}
      <ChevronRight className="chev" size={15} />
    </button>
  );
}

export function Line({ label, children, onClick }: { label: ReactNode; children: ReactNode; onClick?: () => void }) {
  const content = (
    <>
      <span>{label}</span>
      <b>
        {children}
        {onClick && <ChevronRight size={15} />}
      </b>
    </>
  );
  return onClick ? (
    <button className="detailLine" onClick={onClick}>
      {content}
    </button>
  ) : (
    <div className="detailLine">{content}</div>
  );
}
