import { useEffect, type ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { PeriodControl, Spinner, useFullWindow } from "@agency_hub_core/ui";
import { formatTimeOfDay } from "@agency_hub_core/look/format";
import type { PeriodSpec } from "@agency_hub_core/ui/period";
import { productName } from "@agency_hub_core/ui/place";
import { BackLink, type BackTarget } from "./links.js";
import { PageFilter, PageFilterSlot } from "./PageFilter.js";
import { usePeriod } from "./usePeriod.js";

/** A read asked of Hub on the spot (TanStack's): what is made of the rows tells its age in the bar over the screen (RowsNote). */
export interface HubRead {
  isRefetchError: boolean;
  dataUpdatedAt: number;
  isFetching: boolean;
  refetch: () => unknown;
}

export interface ScreenHeaderProps {
  /** h1: the screen's name («Смены»), or the object itself on a deep screen («alex.k»). Never «Команда». */
  title: ReactNode;
  /** The browser tab: «Смены — Hub» in the owner's place, «Мои смены — Workboard» in the team's. Defaults to the title when it is text. */
  documentTitle?: string;
  /** «←» of a deep screen (useBackTarget). */
  back?: BackTarget;
  /** Show the period control (most screens). */
  period?: boolean;
  /** The pointer or the focus is on a period: the screen may ask for it before the press. */
  onPeriodAhead?: (spec: PeriodSpec) => void;
  /** Show the page filter (or the screen's own one, Фаны's). */
  pageFilter?: boolean | ReactNode;
  /**
   * The screen's one main action (or a menu). Without a page filter it stands at
   * the right end, in the filter's place (D15) — keep it short (a verb and an
   * icon, ≤ ~150 px: «Скопировать», «Пригласить»), or the period moves on this
   * screen; the longer words go into its tooltip or the line under the title.
   * With a filter it stands left of the period.
   */
  actions?: ReactNode;
  /**
   * Under the title, left: one sentence of purpose, or facts of a deep screen. Defaults to the period's dates;
   * `null`: no line under the title.
   */
  meta?: ReactNode;
  /** The screen's main read, when it is Hub's: read again without success, the line says «Не обновилось: данные на 23:41». */
  read?: HubRead | undefined;
  /** That line's right end: what else is to be said of the data (how old Hub's copy of a list of «Фаны» is). */
  aside?: ReactNode;
  /** Below the header line, still above the content: tabs of the screen. */
  tabs?: ReactNode;
  /**
   * A working screen that fills the window (Разбор): the frame is the window's
   * height, the page does not scroll, `.wb-content` takes the rest and the
   * screen's panes scroll inside it (`useFullWindow` of packages/ui).
   */
  fill?: boolean;
}

/**
 * The header of every screen (spec §3): the title on the left; the period and
 * the page filter's place on the right. That place is as wide as the closed
 * filter everywhere and holds the filter, or the screen's one action when the
 * screen has no filter (D15), so the period stands in one spot on every screen.
 * The bar sticks while the page scrolls; the dates stand under it.
 */
export function ScreenHeader({ title, documentTitle, back, period = false, onPeriodAhead, pageFilter = false, actions, meta, read, aside, tabs, fill = false }: ScreenHeaderProps) {
  const { spec, period: resolved, today, setPeriod } = usePeriod();
  useFullWindow(fill);
  const name = documentTitle ?? (typeof title === "string" ? title : undefined);
  // The browser tab: the screen, then the product.
  useEffect(() => {
    if (name) document.title = `${name} — ${productName("workboard")}`;
  }, [name]);

  // The dates themselves stand in the period control; here only what they are compared with.
  const dates = period ? (
    <span>
      {resolved.current && spec.kind === "week" ? "Эта неделя · сравнение" : "Сравнение"} с {resolved.previousLabel}
    </span>
  ) : null;
  // What stands under the title: the screen's own line, else the dates; `null` from the screen is no line at all.
  const under = meta === undefined ? dates : meta;
  const old = read?.isRefetchError === true ? read : null;

  return (
    <>
      <header className="wb-header">
        <div className="wb-header__bar">
          <div className="wb-header__titles">
            {back && <BackLink back={back} />}
            <h1 className="wb-header__title">{title}</h1>
          </div>
          <div className="wb-header__controls">
            {pageFilter && actions}
            {period && <PeriodControl value={spec} today={today} onChange={setPeriod} onAhead={onPeriodAhead} />}
            {/*
              The right end is the page filter's place, as wide as the closed filter on every screen (D15): the filter;
              on a screen without one, the screen's action; else empty. So the period never moves — not between
              screens, not when a page is picked, not when the period changes.
            */}
            {(pageFilter || period || actions !== undefined) && (
              <span className="wb-header__slot">
                <PageFilterSlot />
                {/* The slot stacks its children in one cell: the screen's actions (a link, a menu, the period) go in one row. */}
                {pageFilter === true ? <PageFilter /> : pageFilter ? pageFilter : actions !== undefined && <span className="wb-header__actions">{actions}</span>}
              </span>
            )}
          </div>
        </div>
      </header>
      {(under !== null || old !== null || aside !== undefined) && (
        <div className="wb-meta">
          <div className="wb-meta__left">{under}</div>
          {old !== null && (
            <button type="button" className="wb-fresh wb-fresh--old" onClick={() => void old.refetch()} disabled={old.isFetching} title="Hub не ответил. Попробовать сейчас">
              {old.isFetching ? <Spinner /> : <RotateCw size={14} strokeWidth={1.75} aria-hidden />}
              Не обновилось: данные на {formatTimeOfDay(old.dataUpdatedAt)}
            </button>
          )}
          {aside}
        </div>
      )}
      {tabs !== undefined && <div className="wb-tabs">{tabs}</div>}
    </>
  );
}
