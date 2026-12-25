import { ChevronDown, X } from "lucide-react";
import { platformWord } from "@agency_hub_core/look/words";
import { Menu, type MenuEntry } from "@agency_hub_core/ui";
import { usePageFilter } from "./usePageFilter.js";
import { groupPagesByModel, usePages, type HubPage } from "./usePages.js";

/**
 * The header's page filter: «Все страницы» or one page. A chosen page is an ink
 * chip with a cross, so a forgotten filter cannot pass unseen. The list: every
 * page under its model, the platform in quiet words. It narrows what is shown
 * and nothing else (usePageFilter).
 */
export function PageFilter({ pages: own, everyPage = true }: {
  /** The screen's own list (Фаны: the pages of the viewer's teams); absent: the pages the viewer reaches. */
  pages?: readonly HubPage[] | undefined;
  /** «Все страницы» is a choice (a screen of one page has none). */
  everyPage?: boolean;
} = {}) {
  const { page, setPage } = usePageFilter();
  const pages = usePages({ enabled: own === undefined });
  const groups = groupPagesByModel(own ?? pages.data ?? []);

  const items: MenuEntry[] = [
    ...(everyPage ? [{ label: "Все страницы", checked: page === null, onSelect: () => setPage(null) }] : []),
    // A line only between groups: none above the first model when no «Все страницы» stands over it.
    ...groups.flatMap((group, index): MenuEntry[] => [
      ...(everyPage || index > 0 ? [{ separator: true } satisfies MenuEntry] : []),
      { group: group.modelName },
      ...group.pages.map((item): MenuEntry => ({
        label: item.label,
        hint: platformWord(item.platform),
        checked: page === item.label,
        onSelect: () => setPage(item.label),
      })),
    ]),
  ];

  return (
    <Menu
      label="Страница"
      items={items}
      align="end"
      renderTrigger={({ ref, ...trigger }) => page === null ? (
        <button ref={ref} type="button" className="ui-chip ui-chip--md" {...trigger}>
          <span className="ui-chip__text">{everyPage ? "Все страницы" : "Выберите страницу"}</span>
          <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
        </button>
      ) : (
        <span className="ui-chip ui-chip--md ui-chip--selected">
          <button ref={ref} type="button" className="ui-chip__main" aria-label={`Страница: ${page}. Выбрать другую`} {...trigger}>
            <span className="ui-chip__text">{page}</span>
            <ChevronDown size={16} strokeWidth={1.75} aria-hidden />
          </button>
          <button type="button" className="ui-chip__remove" aria-label="Показать все страницы" title="Показать все страницы" onClick={() => setPage(null)}>
            <X size={14} strokeWidth={2} aria-hidden />
          </button>
        </span>
      )}
    />
  );
}

/**
 * The filter's place on a screen without one: the closed filter's very width,
 * unseen and unreachable, so the period beside it stands where it stands on
 * every other screen.
 */
export function PageFilterSlot() {
  return (
    <span className="wb-filter-slot" aria-hidden>
      <span className="ui-chip ui-chip--md">
        <span className="ui-chip__text">Все страницы</span>
        <ChevronDown size={16} strokeWidth={1.75} />
      </span>
    </span>
  );
}
