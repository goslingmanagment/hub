import { isHubBeta } from "@/lib/hubEdition";
import type { AdminConnectivityReportsQuery, ConnectivityReportHead } from "@agency_hub_core/contracts";
import { MOSCOW_TIME_ZONE, toBusinessDate, userRoles } from "@agency_hub_core/shared";
import { roleLabel } from "@agency_hub_core/ui/account";
import { useCallback, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { PeriodControl } from "@/components/layout/PeriodControl";
import { Segmented } from "@/components/ui/Segmented";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useConnectivityReports } from "@/api/queries";
import { useScreenPeriod } from "@/components/layout/useScreenPeriod";
import { staleDataText } from "@/components/shared/QueryNotice";
import { NoAnswerPanel, StatusPanel } from "@/components/shared/StatusPanel";
import { TableSkeleton } from "@/components/shared/TableSkeleton";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { formatCount, formatDayRange } from "@/lib/format";
import { clientHealthRange, type ClientHealthPeriod } from "@/pages/dev/clientHealthView";
import { freshOf, WhenCell } from "../shared.js";
import { ConnectivityReportDrawer } from "./ConnectivityReportDrawer.js";
import { CORRELATION_WORDS, correlationLabel, lastedWord, PLATFORM_WORDS, SOURCE_WORDS, STATUS_BADGES, suiteWord } from "./connectivityWords.js";
import { DiagTicketsCard } from "./DiagTicketsCard.js";

/** The section's own names in the address: the screen's other sections keep theirs. */
const FILTERS = ["who", "source", "platform", "suite", "verdict", "problems"] as const;
type Filter = (typeof FILTERS)[number];
const GUESTS = "role:guest";

function oneOf<T extends string>(words: Readonly<Record<T, unknown>>, value: string | null): T | undefined {
  return value !== null && Object.hasOwn(words, value) ? value as T : undefined;
}

/** `who` is one list of two kinds: a role (`role:chatter`) or a person's key (`u:5`, `g:7`). */
function whoQuery(who: string | null): Pick<AdminConnectivityReportsQuery, "subject" | "role"> {
  if (who === null) return {};
  if (/^[ug]:[0-9]{1,19}$/.test(who)) return { subject: who };
  const role = [...userRoles, "guest" as const].find((one) => who === `role:${one}`);
  return role === undefined ? {} : { role };
}

const codeOf = (value: string | null) => (value !== null && /^[a-z][a-z0-9_]{1,47}$/.test(value) ? value : undefined);

function Select({ label, value, onChange, children }: { label: string; value: string; onChange: (value: string) => void; children: React.ReactNode }) {
  return (
    <select className="select sys-connect-select" aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
      {children}
    </select>
  );
}

/** The chosen value stays in its list even when the days chosen hold none of it. */
const withChosen = (values: readonly string[], chosen: string | undefined) =>
  chosen === undefined || values.includes(chosen) ? values : [...values, chosen];

function ReportRow({ head, onOpen }: { head: ConnectivityReportHead; onOpen: () => void }) {
  const status = STATUS_BADGES[head.status];
  return (
    <tr
      className="sys-click-row"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onOpen();
      }}
    >
      <td className="muted"><WhenCell at={head.startedAt} /></td>
      <td>
        <span className="font-medium">{head.subject.name || head.subject.username || "Без имени"}</span>
        <span className="cell-second">{head.subject.kind === "guest" ? "гость" : roleLabel(head.subject.role ?? "").toLowerCase()}</span>
      </td>
      <td className="sys-connect-what">
        <span className="sys-connect-status">
          <span className={status.badge}>{status.label}</span>
          {head.vpnAgencyEgress !== null && <span className="badge badge-accent" title={`Отчёт пришёл через узел VPN агентства: ${head.vpnAgencyEgress}`}>наш VPN</span>}
          {head.correlation !== null && <span className="text-text-secondary" title={CORRELATION_WORDS[head.correlation.state].why}>{correlationLabel(head)}</span>}
        </span>
        <span className="block">{head.verdictTitle}</span>
        <span className="cell-second">{suiteWord(head.suite)} · <code className="sys-code">{head.verdictCode}</code></span>
      </td>
      <td className="whitespace-nowrap">{isHubBeta && <span className="hub-duration">Длилось </span>}{lastedWord(head)}</td>
      <td>
        <span className="block whitespace-nowrap">{SOURCE_WORDS[head.source]}</span>
        <span className="cell-second whitespace-nowrap">{PLATFORM_WORDS[head.platform]} · {head.clientVersion}</span>
      </td>
    </tr>
  );
}

/**
 * «Связь и обрывы»: what the team's computers told about their connection in the last 30 days, one row per outage, and
 * the tickets of ChatGoose Doctor. Named, unlike «Расширение: замеры»: the owner alone opens it.
 */
export function ConnectivityReportsPanel() {
  return isHubBeta ? <Diagnostics /> : <Reports />;
}

function Diagnostics() {
  const location = useLocation();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const tickets = !search.has("report") && search.get("doctor") === "tickets";

  function show(value: "reports" | "tickets") {
    const next = new URLSearchParams(search);
    next.delete("report");
    if (value === "tickets") next.set("doctor", "tickets");
    else next.delete("doctor");
    void navigate({ search: next.toString(), hash: "connectivity" }, { state: location.state });
  }

  return (
    <div className="stack sys-screen">
      <div className="hub-filters hub-diagnostics">
        <Segmented label="Диагностика связи" value={tickets ? "tickets" : "reports"} onChange={show}
          options={[{ value: "reports", label: "Отчёты" }, { value: "tickets", label: "Билеты Doctor" }]} />
        {!tickets && <PeriodControl />}
      </div>
      {tickets ? <DiagTicketsCard /> : <Reports />}
    </div>
  );
}

function Reports() {
  const { key } = useScreenPeriod("7d");
  const period: ClientHealthPeriod = key === "today" || key === "30d" ? key : "7d";
  const range = clientHealthRange(period, toBusinessDate(new Date(), MOSCOW_TIME_ZONE));
  const [search] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  const who = search.get("who");
  const source = oneOf(SOURCE_WORDS, search.get("source"));
  const platform = oneOf(PLATFORM_WORDS, search.get("platform"));
  const suite = codeOf(search.get("suite"));
  const verdict = codeOf(search.get("verdict"));
  const problemsOnly = search.get("problems") === "1";
  const chosenWho = whoQuery(who);
  const filters = [source, platform, suite, verdict].filter(Boolean).length;
  const filtered = Object.keys(chosenWho).length > 0 || filters > 0 || problemsOnly;
  const [more, setMore] = useState(filters > 0);

  const query = useConnectivityReports({
    ...range,
    ...chosenWho,
    ...(source && { source }),
    ...(platform && { platform }),
    ...(suite && { suite }),
    ...(verdict && { verdict }),
    ...(problemsOnly && { problemsOnly }),
  });
  const { data } = query;

  /** The anchor stays in the address: without it a link to a report would open a closed screen. */
  const change = useCallback((changes: Partial<Record<Filter | "report", string | null>>, replace: boolean) => {
    const next = new URLSearchParams(location.search);
    for (const [name, value] of Object.entries(changes)) {
      if (value === null || value === "") next.delete(name);
      else next.set(name, value);
    }
    void navigate({ search: next.toString(), hash: "connectivity" }, { replace, state: location.state as unknown });
  }, [location.search, location.state, navigate]);

  const filter = (name: Filter) => (value: string) => change({ [name]: value }, true);
  const openReport = (receiptId: string) => change({ report: receiptId }, false);
  const closeReport = useCallback(() => change({ report: null }, true), [change]);
  const reset = () => change(Object.fromEntries(FILTERS.map((name) => [name, null])), true);

  const subjects = data?.facets.subjects ?? [];
  const subjectChosen = chosenWho.subject;
  const receiptId = search.get("report");

  const problemFilter = (
    <label className="fan-check">
      <input type="checkbox" checked={problemsOnly} onChange={(event) => filter("problems")(event.target.checked ? "1" : "")} />
      Только проблемы
    </label>
  );
  const extraFilters = (
    <>
      <Select label="Программа" value={source ?? ""} onChange={filter("source")}>
        <option value="">{isHubBeta ? "Все программы" : "Любая программа"}</option>
        {Object.entries(SOURCE_WORDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </Select>
      <Select label="Система компьютера" value={platform ?? ""} onChange={filter("platform")}>
        <option value="">Любая система</option>
        {Object.entries(PLATFORM_WORDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </Select>
      <Select label="Набор проверок" value={suite ?? ""} onChange={filter("suite")}>
        <option value="">Все проверки</option>
        {withChosen(data?.facets.suites ?? [], suite).map((value) => <option key={value} value={value}>{suiteWord(value)}</option>)}
      </Select>
      <Select label="Вывод" value={verdict ?? ""} onChange={filter("verdict")}>
        <option value="">Любой вывод</option>
        {withChosen(data?.facets.verdicts ?? [], verdict).map((value) => <option key={value} value={value}>{value}</option>)}
      </Select>
    </>
  );

  return (
    <div className={isHubBeta ? "stack" : "space-y-6 sys-screen"}>
      <PageHeader window={`${formatDayRange(range.from, range.to)}, дни по Москве`} fresh={freshOf(query)} />

      <div className="sys-connect-filters" role="group" aria-label="Какие отчёты показать">
        <Select label="Кто" value={chosenWho.subject ?? (chosenWho.role ? `role:${chosenWho.role}` : "")} onChange={filter("who")}>
          <option value="">Все люди</option>
          <optgroup label="По роли">
            {userRoles.map((role) => <option key={role} value={`role:${role}`}>{roleLabel(role)}</option>)}
            <option value={GUESTS}>Гости без логина</option>
          </optgroup>
          {(subjects.length > 0 || subjectChosen !== undefined) && (
            <optgroup label="Человек">
              {subjects.map((one) => <option key={one.key} value={one.key}>{one.kind === "guest" ? `${one.name} (гость)` : one.name}</option>)}
              {subjectChosen !== undefined && !subjects.some((one) => one.key === subjectChosen) && <option value={subjectChosen}>Выбранный человек</option>}
            </optgroup>
          )}
        </Select>
        {isHubBeta ? (
          <>
            {problemFilter}
            <button type="button" className="btn btn-sm" aria-controls="connectivity-more" aria-expanded={more} onClick={() => setMore(!more)}>
              <SlidersHorizontal size={15} aria-hidden /> Фильтры{filters > 0 && <span className="hub-count">{filters}</span>}
            </button>
            {filtered && <button type="button" className="hub-drill" onClick={reset}>Сбросить</button>}
            <div id="connectivity-more" hidden={!more}>{extraFilters}</div>
          </>
        ) : (
          <>{extraFilters}{problemFilter}</>
        )}
      </div>

      {data && query.isError && (
        <Notice tone="warning" role="alert" action={<button type="button" className="btn btn-sm" onClick={() => void query.refetch()}>Повторить</button>}>
          {staleDataText(query.dataUpdatedAt)}
        </Notice>
      )}

      <section className="card" aria-label="Отчёты о связи">
        {!data ? (
          query.isLoading ? <TableSkeleton rows={6} columns={5} /> : <NoAnswerPanel retry={query.refetch} />
        ) : data.items.length === 0 ? (
          filtered ? (
            <StatusPanel
              title="Под фильтр ничего не подошло"
              action={<button type="button" className="btn btn-sm" onClick={reset}>Сбросить фильтр</button>}
            />
          ) : (
            <StatusPanel
              title="За эти дни отчётов нет"
              description="Отчёт присылает ChatGoose Doctor, открытый по билету, или расширение, если сотрудник согласился. Нет отчётов — не значит, что обрывов не было."
            />
          )
        ) : (
          <div className="table-wrap">
            <table className={isHubBeta ? "data-table hub-connection-reports" : "data-table"}>
              <thead>
                <tr>
                  <th>Когда</th>
                  <th>Кто</th>
                  <th>Что случилось</th>
                  <th>Длилось</th>
                  <th>Откуда отчёт</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((head) => <ReportRow key={head.receiptId} head={head} onOpen={() => openReport(head.receiptId)} />)}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {data && data.total > data.items.length && (
        <p className="text-text-secondary">Показаны последние {formatCount(data.items.length)} из {formatCount(data.total)}. Остальные видны, если выбрать человека или меньше дней.</p>
      )}

      {!isHubBeta && <DiagTicketsCard />}
      {receiptId !== null && (!isHubBeta || location.hash === "#connectivity") && <ConnectivityReportDrawer receiptId={receiptId} onOpen={openReport} onClose={closeReport} />}
    </div>
  );
}
