import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Activity, ArrowUpRight, Database, Download, GalleryHorizontal, KeyRound, Network, Radio, Settings2, SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import { FileClock, ListChecks, ListFilter, SlidersHorizontal } from "@agency_hub_core/ui/icons";
import { Link, useLocation } from "react-router";
import { partOfAnchor, screenById, screenParts, type ScreenPart } from "@agency_hub_core/ui/screens";
import { useAuthMe } from "@/api/auth";
import { ScreenFrameContext, type ScreenFrame } from "@/components/ui/screenFrame";

const ICONS: Record<string, LucideIcon> = {
  log: FileClock, queue: ListChecks, database: Database, extension: Activity, connectivity: Network, config: Settings2,
  state: Radio, collection: ListFilter, tools: KeyRound, media: GalleryHorizontal, exports: Download, actions: SlidersHorizontal,
};

/**
 * The developer directory reads nothing until a tool opens. OnlyFans API
 * opens the first permitted tool by default. Keep visited tools mounted so
 * that switching sections preserves drafts and in-flight operations.
 * Deep anchors (e.g. #config-<key>) are scrolled by the tool itself.
 */
export function ScreenSections({ screenId, sections, top, closed = false }: {
  screenId: string;
  sections: Readonly<Record<string, () => ReactNode>>;
  top?: ReactNode;
  closed?: boolean;
}) {
  const { data: auth } = useAuthMe();
  const role = auth?.user.role ?? "team_lead";
  const parts = useMemo(() => screenParts(screenById(screenId), role).filter((part) => sections[part.id] !== undefined), [role, screenId, sections]);
  const location = useLocation();
  const active = partOfAnchor(parts, location.hash) ?? (closed ? null : parts[0]);
  const [built, setBuilt] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (active) setBuilt((prev) => prev.has(active.id) ? prev : new Set([...prev, active.id]));
  }, [active]);

  return (
    <>
      {top && <div className="screen-parts-top empty:hidden">{top}</div>}
      <nav className={active ? "hub-tools" : "hub-directory"} aria-label="Разделы экрана">
        {parts.map((part) => {
          const Icon = ICONS[part.id] ?? SquareTerminal;
          return (
            <Link key={part.id} to={{ search: location.search, hash: part.id }} state={location.state} replace={!!active}
              aria-current={part.id === active?.id ? "page" : undefined} title={active ? part.why : undefined}>
              <span className="hub-glyph"><Icon size={active ? 16 : 20} aria-hidden /></span>
              <span>
                <span className="hub-tool-name">{part.label}</span>
                {!active && <span className="hub-tool-info">{part.why}</span>}
              </span>
              {!active && <ArrowUpRight size={17} aria-hidden />}
            </Link>
          );
        })}
      </nav>
      {parts.map((part) => (built.has(part.id) || part.id === active?.id) && (
        <Section key={part.id} part={part} open={part.id === active?.id}>
          {sections[part.id]!()}
        </Section>
      ))}
    </>
  );
}

function Section({ part, open, children }: { part: ScreenPart; open: boolean; children: ReactNode }) {
  const [windowSlot, setWindowSlot] = useState<HTMLElement | null>(null);
  const frame = useMemo<ScreenFrame>(() => ({
    mode: "section", slots: { title: null, subtitle: null, actions: null, window: windowSlot },
  }), [windowSlot]);
  return (
    <section id={part.id} className="hub-tool-view" hidden={!open} aria-labelledby={`${part.id}-title`}>
      <header className="hub-tool-head">
        <h2 id={`${part.id}-title`} className="sr-only">{part.label}</h2>
        <span className="hub-tool-info">{part.why}</span>
        <span className="screen-part-window" ref={setWindowSlot} />
      </header>
      <ScreenFrameContext.Provider value={frame}>{children}</ScreenFrameContext.Provider>
    </section>
  );
}
