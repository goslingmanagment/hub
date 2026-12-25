import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, X } from "lucide-react";
import { useNavigate } from "react-router";
import { PLATFORM_WORDS } from "@agency_hub_core/look/words";
import type { Screen } from "@agency_hub_core/ui/screens";
import { TextInput } from "@agency_hub_core/ui";
import { useDashboardShell } from "./DashboardShellContext.js";
import { usePageFilter } from "./usePageFilter.js";

type ShellPage = ReturnType<typeof useDashboardShell>["pages"][number];

/** Pages under their models, in the catalog's order. */
function groupByModel(pages: readonly ShellPage[]): { modelName: string; pages: ShellPage[] }[] {
  const groups = new Map<string, { modelName: string; pages: ShellPage[] }>();
  for (const page of pages) {
    const group = groups.get(page.modelSlug);
    if (group) group.pages.push(page);
    else groups.set(page.modelSlug, { modelName: page.modelName, pages: [page] });
  }
  return [...groups.values()];
}

/** Why a page is grey in the list: this screen has nothing of it. */
function outOfScopeNote(page: ShellPage, screen: Screen | null): string | null {
  if (!screen?.platforms || screen.platforms.includes(page.platform)) return null;
  if (page.platform === "telegram" && !screen.platformsShort) return "нет данных";
  return screen.platformsShort ?? "нет данных";
}

/** A chip and the list it opens over the header: closed by Esc and by a click elsewhere. */
function useChipList() {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    function onPointer(event: MouseEvent) {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    }
    window.addEventListener("mousedown", onPointer);
    return () => window.removeEventListener("mousedown", onPointer);
  }, [open]);

  function close() {
    setOpen(false);
    button.current?.focus();
  }
  return {
    open,
    close,
    wrapProps: {
      ref: wrap,
      className: "chip-wrap",
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        close();
      },
    },
    buttonProps: {
      ref: button,
      type: "button" as const,
      "aria-haspopup": "listbox" as const,
      "aria-expanded": open,
      onClick: () => setOpen(!open),
    },
  };
}

/** The rows of a list of pages, under their models; `noteOf` says why a page cannot be picked here. */
function PageOptions({ pages, selected, onPick, noteOf }: {
  pages: readonly ShellPage[];
  selected: string | null;
  onPick: (page: string) => void;
  noteOf?: (page: ShellPage) => string | null;
}) {
  return groupByModel(pages).map((group) => (
    <div key={group.modelName} role="group" aria-label={group.modelName}>
      <div className="menu-group">{group.modelName}</div>
      {group.pages.map((page) => {
        const note = noteOf?.(page) ?? null;
        return (
          <button
            key={page.label}
            type="button"
            role="option"
            className="menu-item"
            aria-selected={selected === page.label}
            disabled={note !== null}
            title={note ?? undefined}
            onClick={() => onPick(page.label)}
          >
            <span className="menu-check">{selected === page.label && <Check size={16} aria-hidden="true" />}</span>
            <span className="min-w-0 truncate">{page.label}</span>
            <span className="menu-item-note">{note ?? PLATFORM_WORDS[page.platform]}</span>
          </button>
        );
      })}
    </div>
  ));
}

/** The filter's list: search from ten pages, «Все страницы», pages by model. Arrows, Enter, Esc. */
function PageList({ rows, selected, onPick, noteOf, whyNotAll }: {
  rows: readonly ShellPage[];
  selected: string | null;
  onPick: (page: string | null) => void;
  noteOf: (page: ShellPage) => string | null;
  /** The screen shows one page at a time: «Все страницы» stays in the list, grey, with this reason. */
  whyNotAll: string | undefined;
}) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter((page) => `${page.label} ${page.modelName} ${page.username ?? ""} ${PLATFORM_WORDS[page.platform]}`.toLowerCase().includes(needle));
  }, [query, rows]);

  function focusRow(delta: 1 | -1) {
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("button.menu-item:not(:disabled)") ?? [])];
    if (buttons.length === 0) return;
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = at < 0 ? (delta === 1 ? 0 : buttons.length - 1) : (at + delta + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    focusRow(event.key === "ArrowDown" ? 1 : -1);
  }

  useEffect(() => {
    list.current?.querySelector<HTMLElement>("input, button.menu-item[aria-selected='true'], button.menu-item:not(:disabled)")?.focus();
  }, []);

  return (
    <div ref={list} className="menu" role="listbox" aria-label="Страницы" onKeyDown={onKeyDown}>
      {rows.length >= 10 && (
        <div className="menu-search">
          <TextInput
            type="search"
            placeholder="Найти страницу"
            aria-label="Найти страницу"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      )}
      {!query && (
        <>
          <button
            type="button"
            role="option"
            className="menu-item"
            aria-selected={selected === null}
            disabled={whyNotAll !== undefined}
            title={whyNotAll}
            onClick={() => onPick(null)}
          >
            <span className="menu-check">{selected === null && <Check size={16} aria-hidden="true" />}</span>
            Все страницы
            {whyNotAll && <span className="menu-item-note">{whyNotAll}</span>}
          </button>
          <div className="menu-rule" />
        </>
      )}
      <PageOptions pages={filtered} selected={selected} onPick={onPick} noteOf={noteOf} />
      {filtered.length === 0 && <p className="menu-group">Такой страницы нет</p>}
    </div>
  );
}

/**
 * The page filter, first thing in the header's reach and in one place on every
 * screen. Off, it is a plain button. On, it is filled with the ink, names the
 * page and has a cross: a filter left on cannot be missed. A screen about every
 * page says so while a page is picked, and a screen with no pages shows nothing:
 * a chip that filters nothing is not drawn.
 */
export function PageFilterChip() {
  const filter = usePageFilter();
  const { pages } = useDashboardShell();
  const { open, close, wrapProps, buttonProps } = useChipList();

  if (filter.mode === "none") return null;
  if (filter.mode === "all") {
    if (!filter.remembered) return null;
    return <span className="page-scope">Все страницы · фильтр {filter.remembered} здесь не действует</span>;
  }

  const substitutes = filter.mode === "one" && filter.onePageWay === "substitute";
  const label = filter.page ?? "Все страницы";
  const toggle = (
    <button {...buttonProps} className={filter.page ? "chip-open" : "chip"} aria-label={`Страница: ${label}`}>
      <span className="truncate">{filter.page && filter.item ? `${filter.page} · ${PLATFORM_WORDS[filter.item.platform]}` : label}</span>
      <ChevronDown size={16} aria-hidden="true" />
    </button>
  );

  return (
    <div {...wrapProps}>
      {filter.page ? (
        <span className="chip chip-on">
          {toggle}
          {!substitutes && (
            <button type="button" className="chip-clear" aria-label="Показать все страницы" title="Показать все страницы" onClick={() => filter.select(null)}>
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </span>
      ) : toggle}
      {open && (
        <PageList
          rows={pages}
          selected={filter.page}
          noteOf={(page) => outOfScopeNote(page, filter.screen)}
          whyNotAll={substitutes ? "только одна страница" : undefined}
          onPick={(page) => {
            close();
            filter.select(page);
          }}
        />
      )}
    </div>
  );
}

/**
 * On a page's card and other screens with the page in the path: the same look,
 * another job. It opens another page's card and leaves the filter alone.
 */
export function OtherPageChip({ current, to }: { current: string; to: (pageLabel: string) => string }) {
  const { pages } = useDashboardShell();
  const navigate = useNavigate();
  const { open, close, wrapProps, buttonProps } = useChipList();

  return (
    <div {...wrapProps}>
      <button {...buttonProps} className="chip">
        Другая страница
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="menu" role="listbox" aria-label="Другая страница">
          <PageOptions
            pages={pages}
            selected={current}
            onPick={(label) => {
              close();
              navigate(to(label));
            }}
          />
        </div>
      )}
    </div>
  );
}
