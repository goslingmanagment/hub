import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { ChevronRight, ChevronDown, ChevronUp, Info } from "lucide-react";
import { Button, IconButton, Modal, Skeleton } from "@agency_hub_core/ui";
import { hasPeriodParams, withPeriod } from "@agency_hub_core/ui/period";
import { shiftPath, useBackState } from "@/shared/links";
import { previewId } from "@/app/document";
import type { TeamNorms } from "@/shared/shiftNorms";
import { HomeJournal, type OpenShift } from "./HomeJournal";
import { SalesTable, SmallSales, type TableProps } from "./SalesTable";
import { PersonOverview } from "./PersonOverview";
import { day, money, span } from "@/shared/format";
import { hasOverview, lengthOf, present, rowCaption, type DayRange, type Row, type JournalItem, type SalesColumn } from "./salesDays";
import "./today-sales.css";

export type PersonalFolding = { collapsed: boolean; saving: boolean; onChange: (folded: boolean) => void };

type Props = {
  rows: Row[];
  columns: SalesColumn[];
  journal: JournalItem[];
  usual: TeamNorms;
  personal?: PersonalFolding;
  page?: string;
  range: DayRange;
  previous: string;
  offTotal: number;
  explanation: ReactNode;
  filters: ReactNode;
  openDays: (range: DayRange, row: string) => void;
  notice?: ReactNode;
  empty?: ReactNode;
  status?: ReactNode;
  full?: boolean;
  /** No rows yet: the table and the journal keep their places. */
  waiting?: boolean;
};

export function TodaySales({
  rows,
  columns,
  journal,
  usual,
  personal,
  range,
  previous: prevLabel,
  page = "",
  offTotal,
  explanation,
  filters,
  openDays,
  notice,
  empty,
  status,
  full = false,
  waiting = false,
}: Props) {
  const me = !!personal;
  const location = useLocation();
  const navigate = useNavigate();
  const state = useBackState(full ? "Смены" : "Сегодня");
  const [search, setSearch] = useSearchParams();
  const [explain, setExplain] = useState(false);
  const pendingFocus = useRef<"row-summary" | "home-journal" | "return" | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  // The router can commit the new row after the next animation frame. Anchor only
  // an explicit pick, once its panel is mounted. Refreshes and Back keep their scroll.
  useLayoutEffect(() => {
    const request = pendingFocus.current;
    if (!request) return;
    pendingFocus.current = null;
    if (request === "return") {
      const source = opener.current;
      opener.current = null;
      const target = source?.isConnected && source.getClientRects().length ? source : document.getElementById("home-sales");
      target?.scrollIntoView({ block: "nearest" });
      target?.focus({ preventScroll: true });
      return;
    }
    const target = document.getElementById(request);
    if (!target) return;
    const top = target.getBoundingClientRect().top;
    if (request === "row-summary" || top < 60 || top > window.innerHeight - 275) target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  }, [location.key]);
  const storage = "workboard-beta-sales/team";
  const [teamCollapsed, setCollapsed] = useState(() => {
    try {
      return !me && previewId === null && !full && localStorage.getItem(storage) === "1";
    } catch {
      return false;
    }
  });
  const collapsed = personal?.collapsed ?? teamCollapsed;
  const collapse = (v: boolean) => {
    if (personal) {
      personal.onChange(v);
      return;
    }
    setCollapsed(v);
    try {
      if (previewId === null && !full) localStorage.setItem(storage, v ? "1" : "0");
    } catch {
      /* Per visit. */
    }
  };
  const { from, to } = range;
  const n = lengthOf(range);
  const team = rows[0];
  const person = rows.find((row) => row.key === search.get("salesRow"))?.key ?? "";
  const picked = search.get(me ? "dayOfShift" : "salesDay") ?? "";
  const date = columns.some((c) => c.from === picked && c.from === c.to) ? picked : "";
  // Today starts on a rolling week, the journal starts on a calendar week.
  // An opened shift, a shared chart and a sorted journal should keep the dates that were on screen.
  const periodSearch = !me && !full && !hasPeriodParams(search)
    ? withPeriod(search, { kind: "range", from, to })
    : search;
  function update(patch: Record<string, string>) {
    const keepDates = patch.salesRow || patch.salesDay || patch.salesShift || patch.salesMetric || patch.sort || patch.journalRows;
    const next = new URLSearchParams(keepDates ? periodSearch : search);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setSearch(next, { replace: true, preventScrollReset: true, state: state.back.state });
  }
  function select(key: string, on: string, overviewDate = "") {
    if (on) setCollapsed(false);
    update({
      salesRow: key, [me ? "dayOfShift" : "salesDay"]: on, above: "", all: "", journalRows: "",
      ...(key && key === person && !on && !overviewDate ? {} : { salesShift: overviewDate, salesMetric: "" }),
    });
  }
  const clear = () => select("", "");
  const closeOverview = () => {
    pendingFocus.current = "return";
    clear();
  };
  const preview = !me && !page && !full;
  const matches = journal.filter((s) => (!person || s.rowKey === person) && (!date || date === s.date));
  const row = rows.find((r) => r.key === person) ?? team;
  const caption = [person && !me ? row?.personName : "", date ? day(date, true) : ""].filter(Boolean).join(" · ");
  const value = date ? row?.cells[columns.findIndex((c) => c.from === date)] : row?.total;
  const extras = value ? value.salesNetMills - value.shiftMills : 0;
  const note =
    caption && value
      ? money(value.salesNetMills) + " · " + rowCaption(value) + (extras ? " · Зачтено отдельно " + money(extras) : "")
      : "";

  const visit: OpenShift = (s, target) => {
    const path = shiftPath(s.userId, s.startedAt, periodSearch);
    const [pathname, query] = path.split("?");
    const params = new URLSearchParams(query);
    if (target === "sales") params.set("review", "sales");
    else if (target) {
      params.set("review", "chats");
      params.set("show", target);
    }
    navigate({ pathname, search: params.toString() }, { state });
  };
  const pick: TableProps["pick"] = (row, col, source) => {
    if (col && col.from !== col.to) return openDays({ from: col.from, to: col.to }, row.key);
    const on = col?.from ?? "";
    const selected = journal.filter((x) => (!row.key || x.rowKey === row.key) && (!on || x.date === on));
    const cell = col ? row.cells[columns.indexOf(col)] : row.total;
    if (col && selected.length === 1 && cell && cell.salesNetMills === cell.shiftMills) return visit(selected[0]!);
    const overview = preview && hasOverview(row) && (!on || !selected.length);
    if (!overview && !selected.length && cell && cell.salesNetMills !== 0) return setExplain(true);
    pendingFocus.current = overview ? "row-summary" : "home-journal";
    opener.current = overview && source ? source : null;
    if (overview) select(row.key, "", on);
    else select(row.key, on);
  };
  // The table and the journal's lines are kept (`memo`): their handlers stay the same and call the latest ones.
  const latest = useRef({ visit, pick, select });
  useLayoutEffect(() => {
    latest.current = { visit, pick, select };
  });
  const onVisit = useCallback<OpenShift>((...args) => latest.current.visit(...args), []);
  const onPick = useCallback<TableProps["pick"]>((...args) => latest.current.pick(...args), []);
  const onPin = useCallback((day: string) => latest.current.select("", day), []);
  const periodTitle = n === 7 ? "За неделю" : "За период";
  const table = { rows, columns, me, person, date, periodTitle, prior: prevLabel, pick: onPick, preview };
  const rollup = !!team;
  const sold = rows.some((r) => present(r.total));
  return (
    <div className={"dailyBlock" + (me ? " dailyMine" : " dailyOwner")} id="home-sales" tabIndex={-1}>
      {preview && person && row && !date && (
        <PersonOverview
          key={person + from + to}
          row={row}
          items={matches}
          range={range}
          prior={prevLabel}
          selected={search.get("salesShift")}
          measure={search.get("salesMetric")}
          update={update}
          open={visit}
          close={closeOverview}
        />
      )}
      <section className={"ui-card dailyCard" + (collapsed ? " isFolded" : "")} aria-label="Продажи по дням">
        <div className="dailyTop">
          <div className="dailyTitle">
            <h2 className="ui-card__title">{n > 8 ? "Продажи по неделям" : "Продажи по дням"}</h2>
            {!collapsed && (
              <button
                className="dailyExplain"
                disabled={!explanation}
                onClick={() => setExplain(true)}
                aria-label="Как считаются продажи и суммы вне смен"
              >
                <Info size={14} />
                {offTotal ? "Вне смен " + money(offTotal) : "Как считается"}
              </button>
            )}
          </div>
          {collapsed ? (
            <button className="dailyFoldTotal" disabled={personal?.saving} onClick={() => collapse(false)}>
              <span>
                {span(from, to)}
                {page ? " · " + page : ""}
              </span>
              {rollup && (
                <>
                  <b>{money(team.total.salesNetMills)}</b>
                  <span>{rowCaption(team.total)}</span>
                </>
              )}
            </button>
          ) : (
            filters
          )}
          <IconButton
            size="sm"
            className="dsFold"
            icon={collapsed ? ChevronDown : ChevronUp}
            label={collapsed ? "Развернуть продажи и журнал" : "Свернуть продажи и журнал"}
            aria-expanded={!collapsed}
            disabled={personal?.saving}
            onClick={() => collapse(!collapsed)}
          />
        </div>
        {!collapsed && (
          <>
            {notice}
            {waiting ? <Skeleton className="dailyWaits" width="auto" height={442} radius={16} /> : sold ? (
              <>
                <SalesTable {...table} />
                <SmallSales {...table} pin={onPin} />
              </>
            ) : (
              <div className="dailyEmpty">{empty ?? "За этот период смен нет"}</div>
            )}
            {sold && (
              <footer>
                <span>{rows.some((r) => r.previous) ? prevLabel : "Сравнение за этот период недоступно"}</span>
                {me && !!offTotal ? (
                  <Button size="sm" variant="ghost" onClick={() => setExplain(true)}>
                    В итоге учтены {money(offTotal)} вне смен <ChevronRight size={16} />
                  </Button>
                ) : (
                  <span className="dailyHelp">
                    {columns.some((c) => c.from !== c.to)
                      ? "Нажмите на сумму, чтобы увидеть дни"
                      : preview ? "Нажмите на имя для аналитики, на сумму — для разбора смены"
                        : "Нажмите на сумму, чтобы открыть смену"}
                  </span>
                )}
              </footer>
            )}
          </>
        )}
      </section>
      {!collapsed && (waiting || journal.length > 0) && (
        waiting ? (
          <section className="ui-card dailyJournal dailyJournalWaits" aria-label="Журнал смен" aria-busy>
            <header><h2 className="ui-card__title">Журнал смен</h2></header>
          </section>
        ) : (
          <HomeJournal
            items={matches}
            caption={caption}
            note={note}
            page={page}
            reset={clear}
            search={search}
            update={update}
            open={onVisit}
            personal={me}
            status={status}
            usual={usual}
          />
        )
      )}
      {explain && explanation && (
        <Modal title="Как считаются продажи" onClose={() => setExplain(false)}>
          <div className="wb-studio grid gap-4 text-14 text-ink-2">{explanation}</div>
        </Modal>
      )}
    </div>
  );
}
