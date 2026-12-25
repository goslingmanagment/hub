import { Fragment, useState } from "react";
import type {
  SystemPlace,
  SystemStateCopy,
  SystemStateReporter,
  SystemStateResponse,
  SystemStateRoutine,
} from "@agency_hub_core/contracts";
import { ArrowDown, ExternalLink, Activity, Server, HardDrive, type LucideIcon } from "lucide-react";
import { Link } from "react-router";
import { useSystemState } from "@/api/systemState";
import { Badge, Card, Disclosure, EmptyState, ErrorState, KeyValue, type KeyValueItem, Notice, QueryNotice, StatusDot, TableSkeleton, type Tone } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { SectionIndex } from "@/components/ui/SectionIndex";
import { formatAgo, formatBytes, formatSeconds } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { freshOf, MomentCell, RowChevron } from "../shared.js";
import {
  COPY_WORD,
  moscowAt,
  periodWords,
  PLACE_TITLE,
  PLACES,
  ROUTINE_WORD,
  routineLine,
  spanWords,
} from "./stateWords.js";

/** The server monitor: CPU, memory, disks and containers of agency-de, the owner's sign-in. */
const SERVER_MONITOR_URL = "https://monitor.gosling-agency.ru";

const RESULT_WORD: Readonly<Record<NonNullable<SystemStateRoutine["lastResult"]>, string>> = {
  ok: "готово",
  failed: "сбой",
  skipped: "нечего делать",
  empty_input: "пустой вход",
};

const ROLE_WORD: Readonly<Record<string, string>> = { api: "API", worker: "фоновые задачи", scheduler: "расписание", sync: "сбор Fansly" };

// ── «Сервер» ────────────────────────────────────────────────────────────────

function ServerBlock({ server, ledger }: { server: SystemStateResponse["server"]; ledger: SystemStateRoutine | undefined }) {
  const down = server.processes.filter((process) => process.state !== "active");
  const queueOld = server.queue.oldestWaitingAgeMs !== null && server.queue.oldestWaitingAgeMs > 5 * 60_000;
  const lines: Array<{ label: string; value: string; tone: Tone; to?: string }> = [
    {
      label: "Процессы Hub",
      tone: down.length === 0 ? "success" : "danger",
      value: down.length === 0
        ? `Работают все ${server.processes.length}: ${server.processes.map((process) => ROLE_WORD[process.role] ?? process.role).join(", ")}`
        : `Не работают: ${down.map((process) => `${ROLE_WORD[process.role] ?? process.role}${process.state === "stale" && process.lastSeenAt ? ` (молчит с ${moscowAt(process.lastSeenAt)})` : ""}`).join(", ")}`,
    },
    {
      label: "Очередь задач",
      tone: server.queue.failedLastHour > 0 || queueOld ? "warning" : "success",
      value: `Ждут ${server.queue.waiting}${server.queue.oldestWaitingAgeMs !== null && server.queue.waiting > 0 ? `, самая старая ${formatSeconds(server.queue.oldestWaitingAgeMs / 1000)}` : ""}; со сбоем за час: ${server.queue.failedLastHour}`,
      to: "/system/dev#queue",
    },
    {
      label: "Открытые сбои",
      tone: server.openIncidents > 0 ? "warning" : "success",
      value: server.openIncidents === 0 ? "Нет" : `${server.openIncidents} ${ruPlural(server.openIncidents, "сбой", "сбоя", "сбоев")}`,
      to: "/system/failures",
    },
  ];
  if (ledger) {
    lines.push({
      label: "Ledger",
      tone: ledger.level === "healthy" ? "success" : "danger",
      value: ledger.level === "healthy" ? `Отвечает${ledger.detail ? `. ${ledger.detail}` : ""}` : routineLine(ledger),
    });
  }
  return (
    <section className="ui-card" aria-labelledby="state-server-title">
      <div className="ui-card__head">
        <h2 id="state-server-title" className="ui-card__title">Сервер</h2>
        {server.revision && <span className="hub-meta mr-auto">Hub · {server.revision.slice(0, 12)}</span>}
        {import.meta.env.MODE === "demo" ? (
          <span className="hub-meta">Монитор сервера · вне демо</span>
        ) : (
          <a href={SERVER_MONITOR_URL} target="_blank" rel="noreferrer" className="ui-link inline-flex items-center gap-1">
            Монитор сервера <ExternalLink size={14} aria-hidden="true" />
          </a>
        )}
      </div>
      <dl className="state-lines">
        {lines.map((line) => (
          <div key={line.label} className="state-line">
            <dt>{line.label}</dt>
            <dd>
              <StatusDot tone={line.tone} />
              {line.to ? <Link to={line.to} className="sys-row-link">{line.value}</Link> : <span>{line.value}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

// ── «Рутины» ────────────────────────────────────────────────────────────────

function RoutineDetail({ routine }: { routine: SystemStateRoutine }) {
  const facts: KeyValueItem[] = [
    { label: "Где", value: PLACE_TITLE[routine.place] },
    { label: "Как часто", value: periodWords(routine.periodSeconds) },
    { label: "Последний запуск", value: routine.lastRunAt ? `${moscowAt(routine.lastRunAt)}, ${formatAgo(routine.lastRunAt)}` : "не было" },
    { label: "Последний успех", value: routine.lastSuccessAt ? `${moscowAt(routine.lastSuccessAt)}, ${formatAgo(routine.lastSuccessAt)}` : "не было" },
    { label: "Итог последнего запуска", value: routine.lastResult ? RESULT_WORD[routine.lastResult] : "не виден" },
  ];
  if (routine.failedStreak > 0) facts.push({ label: "Сбоев подряд", value: String(routine.failedStreak) });
  if (routine.emptySince) facts.push({ label: "Пусто на входе с", value: moscowAt(routine.emptySince) });
  if (routine.emptyThresholdSeconds !== null) facts.push({ label: "Пустой вход дольше этого — проблема", value: spanWords(routine.emptyThresholdSeconds * 1000) });
  if (routine.state !== "unchecked" && routine.level !== "problem") facts.push({ label: "Будет считаться молчащей после", value: moscowAt(routine.silentAfter) });
  if (routine.detail) facts.push({ label: "Подробности", value: routine.detail });
  facts.push(
    { label: "Прислал", value: `${routine.reportedBy ?? "Hub сам"}, ${formatAgo(routine.reportedAt)}` },
    { label: "Ключ", value: <span className="sys-code">{routine.key}</span> },
  );
  return <KeyValue items={facts} />;
}

function RoutineRows({ routines, open, toggle }: { routines: readonly SystemStateRoutine[]; open: string | null; toggle: (key: string) => void }) {
  return (
    <div className="ui-table-wrap">
      <table className="ui-table state-table">
        <thead>
          <tr>
            <th>Задача</th>
            <th className="state-col-mark">Состояние</th>
          </tr>
        </thead>
        <tbody>
          {routines.map((routine) => {
            const opened = open === routine.key;
            const word = ROUTINE_WORD[routine.state];
            return (
              <Fragment key={routine.key}>
                <tr className="sys-click-row" id={`routine-${routine.key}`} onClick={() => toggle(routine.key)}>
                  <td>
                    <span className="state-title">
                      <RowChevron open={opened} label={`Подробнее: ${routine.title}`} onToggle={() => toggle(routine.key)} />
                      <span className="sys-row-link">{routine.title}</span>
                    </span>
                    <span className="cell-second state-second">{routineLine(routine)}</span>
                  </td>
                  <td className="state-col-mark"><Badge tone={word.tone} bare={routine.level === "healthy"}>{word.word}</Badge></td>
                </tr>
                {opened && (
                  <tr className="sys-detail-row">
                    <td colSpan={2}><div className="sys-indent"><RoutineDetail routine={routine} /></div></td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The ledger's own scheduler, under «Сервер»: Hub reads its jobs; no answer or its scheduler off is «не проверено». */
function LedgerLine({ reporter }: { reporter: SystemStateReporter }) {
  if (reporter.fresh) {
    return <p className="state-reporter">Задачи ledger: ledger сообщил о них {formatAgo(reporter.lastReportAt)}.</p>;
  }
  const since = reporter.uncheckedSince ?? reporter.lastReportAt;
  return (
    <Notice
      tone="off"
      className="mx-6 mt-2 mb-3"
      title={<>{reporter.uncheckedReason ?? "Ledger не сообщает о своих задачах"} с {moscowAt(since)}</>}
    >
      Строки задач ledger ниже не проверены: Hub не знает, идут ли они. Зелёными они не станут, пока ledger не ответит.
    </Notice>
  );
}

/** A place's reporter in one line: who tells Hub about it, and when it last did. */
function ReporterLine({ place, reporter, ledger }: { place: SystemPlace; reporter: SystemStateReporter | undefined; ledger?: SystemStateReporter | undefined }) {
  if (place === "server") {
    return (
      <>
        <p className="state-reporter">Hub проверяет сам{reporter ? `, последний раз ${formatAgo(reporter.lastReportAt)}` : ""}.</p>
        {ledger && <LedgerLine reporter={ledger} />}
      </>
    );
  }
  if (!reporter) return <p className="state-reporter">{PLACE_TITLE[place]} пока не присылает состояние.</p>;
  if (reporter.fresh) {
    return <p className="state-reporter">Сборщик прислал состояние {formatAgo(reporter.lastReportAt)}.</p>;
  }
  const since = `${moscowAt(reporter.lastReportAt)}, уже ${spanWords(Date.now() - Date.parse(reporter.lastReportAt))}`;
  return (
    <Notice
      tone={reporter.silentProblem ? "danger" : "off"}
      className="mx-6 mt-2 mb-3"
      title={<>{PLACE_TITLE[place]} не присылает состояние с {since}</>}
    >
      {reporter.silentProblem
        ? "Строки ниже не проверены: Hub не знает, работают ли они. Это не сбой рутин, а молчание сборщика."
        : `Вне часов наблюдения${reporter.hours ? ` (с ${reporter.hours.from}:00 до ${reporter.hours.to}:00 мск)` : ""} это нормально. Строки ниже не проверены.`}
    </Notice>
  );
}

function PlaceGroup({ place, routines, reporter, ledger }: {
  place: SystemPlace;
  routines: readonly SystemStateRoutine[];
  reporter: SystemStateReporter | undefined;
  ledger?: SystemStateReporter | undefined;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (key: string) => setOpen((current) => (current === key ? null : key));
  const shown = routines.filter((routine) => routine.level === "problem" || routine.level === "attention");
  // Not checked and fine are two folds: a line nobody could check is never counted as «в порядке».
  const unchecked = routines.filter((routine) => routine.level === "unchecked");
  const healthy = routines.filter((routine) => routine.level === "healthy");
  return (
    <div className="state-place" id={`place-${place}`}>
      <div className="state-place-head">
        <h3 className="state-place-title">{PLACE_TITLE[place]}</h3>
        {routines.length > 0 && <span className="state-place-count">{routines.length} {ruPlural(routines.length, "задача", "задачи", "задач")}</span>}
      </div>
      <ReporterLine place={place} reporter={reporter} ledger={ledger} />
      {shown.length > 0 && <RoutineRows routines={shown} open={open} toggle={toggle} />}
      {unchecked.length > 0 && (
        <Disclosure className="state-fold" summary={`Не проверено: ${unchecked.length}`}>
          <RoutineRows routines={unchecked} open={open} toggle={toggle} />
        </Disclosure>
      )}
      {healthy.length > 0 && (
        <Disclosure className="state-fold" summary={`В порядке: ${healthy.length}`}>
          <RoutineRows routines={healthy} open={open} toggle={toggle} />
        </Disclosure>
      )}
    </div>
  );
}

// ── «Копии» ─────────────────────────────────────────────────────────────────

function CopyDetail({ copy }: { copy: SystemStateCopy }) {
  return (
    <KeyValue
      items={[
        { label: "Откуда", value: copy.source },
        { label: "Куда", value: copy.destination },
        { label: "Новейшая снята", value: copy.takenAt ? `${moscowAt(copy.takenAt)}, ${formatAgo(copy.takenAt)}` : "нет ни одной" },
        { label: "Размер", value: formatBytes(copy.bytes) },
        { label: "Хранится", value: copy.kept === null ? "не известно" : `${copy.kept} ${ruPlural(copy.kept, "копия", "копии", "копий")}` },
        ...(copy.detail ? [{ label: "Подробности", value: copy.detail }] : []),
        { label: "Прислал", value: `${copy.reportedBy ?? "Hub сам"}, ${formatAgo(copy.reportedAt)}` },
        { label: "Ключ", value: <span className="sys-code">{copy.key}</span> },
      ]}
    />
  );
}

function CopyRows({ copies, limitHours }: { copies: readonly SystemStateCopy[]; limitHours: number }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="ui-table-wrap">
      <table className="ui-table hub-records state-table">
        <thead>
          <tr>
            <th>Копия</th>
            <th className="state-col-when">Снята (мск)</th>
            <th className="state-col-mark">Состояние</th>
          </tr>
        </thead>
        <tbody>
          {copies.map((copy) => {
            const opened = open === copy.key;
            const word = COPY_WORD[copy.state];
            const toggle = () => setOpen((current) => (current === copy.key ? null : copy.key));
            return (
              <Fragment key={copy.key}>
                <tr className="sys-click-row" id={`copy-${copy.key}`} onClick={toggle}>
                  <td>
                    <span className="state-title">
                      <RowChevron open={opened} label={`Подробнее: ${copy.title}`} onToggle={toggle} />
                      <span className="sys-row-link">{copy.title}</span>
                    </span>
                    <span className="cell-second state-second">
                      {copy.source}, {copy.destination}
                      {copy.bytes !== null && ` · ${formatBytes(copy.bytes)}`}
                      {copy.kept !== null && copy.kept > 0 && `, хранится ${copy.kept} ${ruPlural(copy.kept, "копия", "копии", "копий")}`}
                      {copy.state === "stale" && (copy.takenAt ? `. Старше ${limitHours} ч` : ". Копий нет")}
                    </span>
                  </td>
                  <td data-field="Снята (МСК)" className="state-col-when"><MomentCell at={copy.takenAt} empty="нет" /></td>
                  <td className="state-col-mark"><Badge tone={word.tone} bare={copy.level === "healthy"}>{word.word}</Badge></td>
                </tr>
                {opened && (
                  <tr className="sys-detail-row">
                    <td colSpan={3}><div className="sys-indent"><CopyDetail copy={copy} /></div></td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ── The screen ──────────────────────────────────────────────────────────────

/** Jump to the exact check, keeping the server, reports and copy collection independent. */
function StateProblems({ data }: { data: SystemStateResponse }) {
  const panel: { Icon: LucideIcon; title: string; label: string; target: string; caution?: boolean }[] = [];
  for (const reporter of data.reporters) {
    if (reporter.silentProblem) panel.push({
      Icon: Server, title: `${PLACE_TITLE[reporter.place]} · ${reporter.reporter}`,
      label: "Нет сигнала", target: `place-${reporter.place}`,
    });
  }
  for (const routine of data.routines) {
    if (routine.level === "problem" || routine.level === "attention") panel.push({
      Icon: Activity, title: routine.title, label: ROUTINE_WORD[routine.state].word,
      target: `routine-${routine.key}`, caution: routine.level === "attention",
    });
  }
  for (const copy of data.copies) {
    if (copy.level === "problem") panel.push({
      Icon: HardDrive, title: copy.title, label: COPY_WORD[copy.state].word, target: `copy-${copy.key}`,
    });
  }
  if (!panel.length) return null;
  return (
    <Card
      padding="none"
      className="hub-state-warnings"
      title={<>Проверить <span className="hub-count">{panel.length}</span></>}
      actions={<span className="hub-meta">Сборщики, регулярные задачи и копии</span>}
    >
      {panel.sort((a, b) => Number(!!a.caution) - Number(!!b.caution)).map(({ Icon, title, label, target, caution }) => (
        <a href={`#${target}`} key={`${target}-${title}`} className="hub-state-issue">
          <Icon size={17} aria-hidden />
          <span>{title}</span>
          <Badge tone={caution ? "warning" : "danger"}>{label}</Badge>
          <ArrowDown size={15} aria-hidden />
        </a>
      ))}
    </Card>
  );
}

/** Система → «Состояние»: every routine and every copy, problems first, from the owner's place. */
export function SystemStatePage() {
  const query = useSystemState();
  const data = query.data;
  const reporterOf = (place: SystemPlace) => data?.reporters.find((reporter) => reporter.place === place && (place !== "server" || reporter.reporter === "hub"));

  return (
    <div className="space-y-6 sys-screen state-screen">
      <PageHeader fresh={freshOf(query)} />
      <QueryNotice error={query.isError && data !== undefined} stale retry={query.refetch} at={query.dataUpdatedAt} />

      {!data ? (
        <Card padding="none">
          {query.isLoading ? <TableSkeleton rows={6} columns={3} /> : <ErrorState onRetry={query.refetch} />}
        </Card>
      ) : (
        <>
          <StateProblems data={data} />
          <SectionIndex
            label="Состояние системы"
            items={[
              { id: "state-server-title", label: "Сервер" },
              { id: "state-routines-title", label: "Регулярные задачи", count: data.routines.length },
              { id: "state-copies-title", label: "Копии", count: data.copies.length },
            ]}
          />
          <ServerBlock server={data.server} ledger={data.routines.find((routine) => routine.key === "server.ledger.service")} />

          <section className="ui-card" aria-labelledby="state-routines-title">
            <div className="ui-card__head">
              <h2 id="state-routines-title" className="ui-card__title">Регулярные задачи</h2>
              <span className="ui-card__desc">Сервер, Мак и ПК</span>
            </div>
            {PLACES.map((place) => (
              <PlaceGroup
                key={place}
                place={place}
                routines={data.routines.filter((routine) => routine.place === place)}
                reporter={reporterOf(place)}
                ledger={place === "server" ? data.reporters.find((reporter) => reporter.reporter === "ledger") : undefined}
              />
            ))}
          </section>

          <section className="ui-card" aria-labelledby="state-copies-title">
            <div className="ui-card__head">
              <h2 id="state-copies-title" className="ui-card__title">Копии</h2>
              <span className="ui-card__desc">Старше {data.limits.copyStaleHours} ч: проблема</span>
            </div>
            {data.copies.length === 0
              ? <EmptyState title="Копии пока никто не прислал">Сборщик мака присылает их вместе с рутинами.</EmptyState>
              : <CopyRows copies={data.copies} limitHours={data.limits.copyStaleHours} />}
          </section>
        </>
      )}

      <Disclosure>
        <p>
          Рутина молчит, если не запускалась дольше двух своих периодов и ещё 10 минут. Сбои подряд: два последних запуска
          кончились сбоем. Пустой вход: рутина работает, но ей нечего разбирать дольше порога, который задан для неё на маке.
          «Нечего делать» и «итог не виден» не считаются ни успехом, ни сбоем. Копия старше 36 часов устарела.
        </p>
        <p>
          Если мак не присылает состояние дольше {data?.limits.reporterSilentMinutes ?? 30} минут, его строки «не проверено»: не
          зелёные и не красные. В часы наблюдения за маком это само дело. Каждая проблема открывает дело у вас и закрывается
          сама, когда проходит. Время московское.
        </p>
      </Disclosure>
    </div>
  );
}
