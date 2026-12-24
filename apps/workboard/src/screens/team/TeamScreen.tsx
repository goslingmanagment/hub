import { ExternalLink } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { CHATTER_SHIFT_MIN_MESSAGES, CHATTER_SHIFT_MIN_WORKED_MINUTES, isChatTeamRole } from "@agency_hub_core/contracts";
import { Button, Card, Delta, Disclosure, Duration, EmptyState, ErrorState, Mark, Money, Notice, PageLabels, Person, Skeleton, Table, Tooltip, readDelta, type Column, type PersonStatus, type SortState } from "@agency_hub_core/ui";
import { formatDay, formatDuration } from "@agency_hub_core/ui/format";
import { whenWords } from "@agency_hub_core/ui/people/when";
import { capitalized, periodWords, PERSON_ROLE_WORD, statusOf, versusTitle } from "@agency_hub_core/ui/people/words";
import { leadOnly } from "@/shared/leadOnly";
import { hubHref, personCodePath, useBackState, useRowBackState } from "@/shared/links";
import { formatAiUnedited, formatReplyMedian, formatUnanswered, METRICS, PACE_LABEL, PERIOD_PACE_HINT, PER_SHIFT_HINT, shiftPace } from "@/shared/metrics";
import { PartPlace } from "@/shared/part";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { TeamTabs } from "./TeamTabs";
import { usePageFilter } from "@/shared/usePageFilter";
import { usePages } from "@/shared/usePages";
import { usePeriod } from "@/shared/usePeriod";
import { useMe } from "@/shared/useMe";
import { Head } from "./Head.js";
import { PaceCell } from "./PaceCell.js";
import { SlowFailed } from "./SlowFailed.js";
import { usePeopleList, type PeopleList, type PersonNumbers } from "./data.js";
import { lastSeenOf, liveLogins, onPagesOf, slotSummary, useTeamPeople, type RegistryPerson } from "./registry.js";
import "./people.css";

const WeeklyGuides = leadOnly(() => import("./WeeklyGuides.js"));

function GuideDisclosure() {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure summary="Ориентиры недели" hint="Все страницы" size="md" open={open} onOpenChange={setOpen}>
      {open && <PartPlace fallback={<Skeleton height={120} />}><WeeklyGuides /></PartPlace>}
    </Disclosure>
  );
}

/**
 * «Команда» (products plan §2.3): the team at work, one row per person of the registry (registry.ts) whatever logins
 * they hold — name, the pages they work, the slot — and the period's numbers of today's list (spec §4.3) summed over
 * the person's logins: money and its change, per hour, message pace, how fast they answer, who was left waiting at the end of a
 * shift, how much the AI wrote unedited, what the AI cost (the owner's). Working people first (without a shift in the
 * period, the last rows); the rest of the team and «Ушли» folded with a count. The owner sees every team, a team lead
 * (or anyone who leads a team by its records) their teams (Hub cuts the reads, products package T), and nothing about
 * money but the sales. Who a person is and what they may — logins, page access, rights, the invite, agents' proposals —
 * is Hub «Люди»: the owner's link at the top leads there.
 */
export function TeamScreen() {
  const { period, setPeriod } = usePeriod();
  const { page } = usePageFilter();
  const { isOwner } = useMe();
  const numbers = usePeopleList(period, page);
  const registry = useTeamPeople();
  const visible = usePages();
  const location = useLocation();
  const [sort, setSort] = useListSort();
  const rowState = useRowBackState("Команда");

  const { rows, others, left } = useMemo(() => {
    const rows: Row[] = [];
    const others: RegistryPerson[] = [];
    const left: RegistryPerson[] = [];
    const leadPages = isOwner ? null : new Set((visible.data ?? []).map((one) => one.label));
    for (const person of registry.data?.people ?? []) {
      if (person.kind !== "human") continue;
      const own = numbers.of({ code: person.code, userIds: person.logins.map((login) => login.userId) });
      const worked = own.work !== null && own.work.shifts + (own.work.previous?.shifts ?? 0) > 0;
      if (!onPagesOf(person, leadPages, worked) || (!isChatTeamRole(person.role) && !worked)) continue;
      if (page !== null && !worked && !person.workingPages.some((one) => one.pageLabel === page)) continue;
      if (person.state === "left") left.push(person);
      else if (person.state === "working" || person.state === "set_up") {
        // Every chatter, even without shifts, and anyone else who worked. Fold the rest below.
        if (person.role === "chatter" || (own.work?.shifts ?? 0) > 0) rows.push({ person, numbers: own });
        else others.push(person);
      }
    }
    others.sort((a, b) => (OTHERS_ORDER[a.role] ?? 9) - (OTHERS_ORDER[b.role] ?? 9) || a.displayName.localeCompare(b.displayName, "ru"));
    left.sort((a, b) => (b.leftOn ?? "").localeCompare(a.leftOn ?? ""));
    return { rows, others, left };
  }, [registry.data, numbers.of, isOwner, visible.data, page]);

  const columns = useColumns(numbers, isOwner, page);
  // Nobody is quiet while there are no numbers: who worked is not known yet.
  const known = numbers.main === "ready";
  const sorted = useMemo(() => sortedRows(rows, columns, sort, known), [rows, columns, sort, known]);
  const firstOff = known ? sorted.find(isQuiet) : undefined;
  const noShifts = known && rows.length > 0 && rows.every(isQuiet);

  return (
    <>
      <ScreenHeader
        title="Команда"
        tabs={<TeamTabs />}
        period
        pageFilter
        meta={numbers.comparable ? undefined : <NothingToCompare knownSince={numbers.knownSince} />}
      />
      <div className="wb-content">
        {registry.isError && !registry.data ? (
          <Card><ErrorState onRetry={() => void registry.refetch()} retrying={registry.isFetching} /></Card>
        ) : (
          <>
            {numbers.tooLong && (
              <Notice tone="warning" action={<Button size="sm" onClick={() => setPeriod({ kind: "days", days: 30 })}>Показать 30 дней</Button>}>
                Hub считает смены не больше чем за 31 день: числа периода не показаны.
              </Notice>
            )}
            {numbers.main === "failed" && (
              <Notice tone="warning" role="alert" action={<Button size="sm" onClick={numbers.refresh}>Повторить</Button>}>Числа периода не пришли. Это не ноль: Hub их не прислал.</Notice>
            )}
            {numbers.quality === "failed" && <SlowFailed onRetry={numbers.refresh} />}
            <div className="registry-toolbar">
              <span className="registry-toolbar__counts">
                {registry.data ? <TeamCounts working={rows.length + others.length} left={left.length} /> : <Skeleton width={200} />}
              </span>
              {isOwner && (
                <a className="access-link" href={hubHref("/people")}>
                  Люди и доступ в Hub <ExternalLink size={14} strokeWidth={1.75} aria-hidden />
                </a>
              )}
            </div>
            <Table
              label="Команда за период"
              className="people-table registry-table"
              columns={columns}
              rows={sorted}
              rowKey={(row) => row.person.code}
              rowHref={(row) => personCodePath(row.person.code, location.search)}
              rowState={rowState}
              {...(known ? { rowQuiet: isQuiet } : {})}
              // The spare width goes to «Человек» (its second line uses it), not shared out between the numbers.
              fit={false}
              rowClassName={(row) => (row === firstOff && row !== sorted[0] ? "people-row--off" : undefined)}
              sort={sort}
              onSortChange={setSort}
              align="first-line"
              loading={registry.data === undefined}
              skeletonRows={8}
              skeletonLines={2}
              empty={(
                <EmptyState title={page ? `На ${page} никто не работает` : "В команде пока никого"}>
                  {page ? "Ни у кого это не рабочая страница, и смен на ней за период не было."
                    : isOwner ? "Людей приглашают в Hub, в «Людях»: человек получит ссылку и сам придумает пароль." : "Здесь будут люди ваших команд."}
                </EmptyState>
              )}
            />
            {noShifts && <p className="people-note">{capitalized(periodWords(period))} смен не было.</p>}
            {others.length > 0 && (
              <Disclosure summary="Остальные" hint={String(others.length)} size="md">
                <p className="access-text">Кто в команде, но без смен за период: владелец, тимлиды, контент-менеджеры, подрядчики.</p>
                <div className="people-folded">
                  {others.map((person) => <CodeLink key={person.code} person={person} hint={otherHint(person)} />)}
                </div>
              </Disclosure>
            )}
            {left.length > 0 && (
              <Disclosure summary="Ушли" hint={String(left.length)} size="md">
                <div className="people-folded">
                  {left.map((person) => <CodeLink key={person.code} person={person} hint={person.leftOn ? `в команде до ${formatDay(person.leftOn)}` : "день ухода не записан"} status="disabled" />)}
                </div>
              </Disclosure>
            )}
            {page && (
              <p className="people-note">
                Фильтр {page} сужает смены и продажи. Темп, медиана ответа, число фанов без ответа и доля ИИ без правки считаются по всей смене.
                {isOwner && " Траты на ИИ включают все страницы."}
              </p>
            )}
          </>
        )}
        {isOwner && <GuideDisclosure />}
        <HowItCounts versus={versusTitle(period)} />
      </div>
    </>
  );
}

interface Row {
  person: RegistryPerson;
  numbers: PersonNumbers;
}

/** «Сравнить не с чем: Hub пишет смены с 24 окт.» instead of the dates compared with, when nobody has a window before. */
function NothingToCompare({ knownSince }: { knownSince: string | null }) {
  return <span>Сравнить не с чем{knownSince ? `: Hub записывает смены с ${formatDay(knownSince)}` : ": у Hub нет прошлого периода"}</span>;
}

/** «12 в команде · 3 ушли», of the people on screen. */
function TeamCounts({ working, left }: { working: number; left: number }) {
  const parts = [
    `${working} в команде`,
    left > 0 ? `${left} ${left === 1 ? "ушёл" : "ушли"}` : null,
  ].filter(Boolean);
  return <>{parts.join(" · ")}</>;
}

/** The order of «Остальные»: the owner, then team leads, content managers, contractors, anyone else. */
const OTHERS_ORDER: Readonly<Record<string, number>> = { owner: 0, team_lead: 1, chatter: 2, content_manager: 3, contractor: 4 };

/** «Тимлид · в сети 2 ч назад», «Подрядчик · без входа в Hub». */
function otherHint(person: RegistryPerson): string {
  const seen = lastSeenOf(person);
  const where = liveLogins(person).length === 0 ? "без входа в Hub" : seen ? `в сети ${whenWords(seen)}` : "входов не было";
  return `${PERSON_ROLE_WORD[person.role] ?? person.role} · ${where}`;
}

/** A person's name that opens their card; «←» of the card comes back here. */
function CodeLink({ person, hint, status = "away" }: { person: RegistryPerson; hint: string; status?: PersonStatus }) {
  const location = useLocation();
  const state = useBackState("Команда");
  return (
    <Link to={personCodePath(person.code, location.search)} state={state} className="ui-quiet-link">
      <Person name={person.displayName} status={status} hint={hint} />
    </Link>
  );
}

const SORT_KEYS = new Set(["who", "shifts", "sales", "hour", "pace", "reply", "unanswered", "ai", "spend"]);
const DEFAULT_SORT: SortState = { key: "sales", direction: "desc" };

/** The order in the address (`?sort=reply&dir=desc`): «←» from a person comes back to the same order. */
function useListSort(): [SortState, (next: SortState) => void] {
  const [search, setSearch] = useSearchParams();
  const key = search.get("sort");
  const sort: SortState = key && SORT_KEYS.has(key) ? { key, direction: search.get("dir") === "asc" ? "asc" : "desc" } : DEFAULT_SORT;
  const setSort = (next: SortState) => setSearch((current) => {
    const updated = new URLSearchParams(current);
    if (next.key === DEFAULT_SORT.key && next.direction === DEFAULT_SORT.direction) {
      updated.delete("sort");
      updated.delete("dir");
    } else {
      updated.set("sort", next.key);
      updated.set("dir", next.direction);
    }
    return updated;
  }, { replace: true });
  return [sort, setSort];
}

/** A row that did not work the period: no shift in it. */
function isQuiet(row: Row): boolean {
  return !row.numbers.work || row.numbers.work.shifts === 0;
}

/** The rows in the chosen order; the quiet ones always last, under a line (spec §4.3): they are not compared with the working ones. */
function sortedRows(rows: readonly Row[], columns: readonly Column<Row>[], sort: SortState, known: boolean): Row[] {
  const value = columns.find((column) => column.key === sort.key)?.sortValue;
  const factor = sort.direction === "asc" ? 1 : -1;
  const byValue = (left: Row, right: Row) => {
    if (!value) return 0;
    const a = value(left);
    const b = value(right);
    const aMissing = a === null || a === undefined;
    const bMissing = b === null || b === undefined;
    // Missing values stay last in both directions.
    if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1;
    if (typeof a === "string" && typeof b === "string") return a.localeCompare(b, "ru") * factor;
    return (Number(a) - Number(b)) * factor;
  };
  const off = (row: Row) => (known && isQuiet(row) ? 1 : 0);
  return [...rows].sort((left, right) => off(left) - off(right) || byValue(left, right) || left.person.displayName.localeCompare(right.person.displayName, "ru"));
}

/** A number with its change under it; nothing under it when there is nothing to compare with. */
function WithDelta({ children, change }: { children: ReactNode; change: ReactNode }) {
  return (
    <span className="people-num">
      <span>{children}</span>
      {change}
    </span>
  );
}

function Pending() {
  return <span className="people-pending"><Skeleton width={56} /></span>;
}

function Dash({ hint }: { hint: string }) {
  return <Tooltip content={hint} align="end"><span className="people-dash">—</span></Tooltip>;
}

/** A column of a quality number: its hint says what it counts and that it is the average of the period's shifts. */
function qualityHint(key: keyof typeof METRICS): ReactNode {
  return <>{METRICS[key].hint} {PER_SHIFT_HINT}</>;
}

function useColumns(list: PeopleList, isOwner: boolean, page: string | null): Column<Row>[] {
  const { period } = usePeriod();
  const versus = versusTitle(period);
  const { team, comparable } = list;
  const loading = list.main === "loading";
  // Outliers are marked only among three or more people with numbers (as before the registry).
  const crowd = list.withQuality >= 3;
  return useMemo(() => {
    /**
     * The change against the window before, by the one rule of Delta (D13): calm better / worse colours as on «Смены»,
     * «было $X» / «впервые» at a small base; nothing when there is nothing to compare with. `base`: the money behind a rate.
     */
    const change = (current: number | null, previous: number | null | undefined, base?: number | null) => {
      if (!comparable || previous === null || previous === undefined) return null;
      if (readDelta(current ?? 0, previous, { base }).kind === "none") return null;
      return <Delta current={current ?? 0} previous={previous} base={base} title={versus} />;
    };
    const quality = (row: Row, show: (value: NonNullable<PersonNumbers["quality"]>) => ReactNode) => {
      if (loading) return <Pending />;
      if (!row.numbers.work || row.numbers.work.shifts === 0) return <Dash hint="Смен не было" />;
      if (row.numbers.quality === undefined) return list.quality === "failed" ? <Dash hint="Hub не ответил" /> : <Pending />;
      if (row.numbers.qualityPending) return <Dash hint="Числа смен ещё считаются: появятся через несколько минут" />;
      if (row.numbers.quality === null) return <Dash hint="Смена ещё идёт: числа будут после её конца" />;
      return show(row.numbers.quality);
    };
    // That a number is the average per shift is said in each header's hint (PER_SHIFT_HINT), not as a line under the
    // label; under a page filter the header still warns that these numbers count the whole shift on every page.
    const perShift = page ? { sub: "вся смена" } : {};
    const onPage = page ? { sub: page } : {};
    const columns: Column<Row>[] = [
      {
        key: "who",
        header: <Head lines={["Человек"]} sub="страницы · график по Москве" />,
        headerWrap: false,
        grow: true,
        sortValue: (row) => row.person.displayName,
        cell: (row) => {
          const { person, numbers } = row;
          const slot = slotSummary(person);
          const going = numbers.now.onShiftSince ? statusOf({ state: "active", disabledAt: null, now: numbers.now }).words : null;
          // Line 2, one line: the shift going on now (green) and the working pages, then the slot. The rest is the card's.
          // A slot that does not fit whole is left out of the row (packages/ui styles/people.css), never cut to a stub.
          const head: ReactNode[] = [
            going ? <span key="live" className="registry-who__live">{going}</span> : null,
            person.workingPages.length > 0 ? <PageLabels key="pages" labels={person.workingPages.map((one) => one.pageLabel)} max={3} className="registry-who__pages" /> : null,
          ].filter((part) => part !== null);
          return (
            <Person
              name={person.displayName}
              status={going ? "working" : "away"}
              hint={head.length === 0 && !slot.main ? undefined : (
                <span className="registry-who__line">
                  {head.length > 0 && (
                    <span className="registry-who__head">
                      {head.map((part, index) => <span key={index}>{index > 0 && <span className="registry-who__sep" aria-hidden>·</span>}{part}</span>)}
                    </span>
                  )}
                  {slot.main && (
                    <span className="registry-who__tail">{head.length > 0 && <span className="registry-who__sep" aria-hidden>·</span>}{slot.main}</span>
                  )}
                </span>
              )}
              className="registry-who"
            />
          );
        },
      },
      {
        key: "shifts",
        header: "Смены",
        numeric: true,
        sortValue: (row) => row.numbers.work?.shifts ?? 0,
        cell: (row) => loading ? <Pending /> : !row.numbers.work || row.numbers.work.shifts === 0
          ? <span className="people-dash">0</span>
          : (
            <span className="people-num">
              <span>{row.numbers.work.shifts}</span>
              <span className="people-num__sub"><Duration minutes={row.numbers.work.workedMinutes} /></span>
            </span>
          ),
      },
      {
        key: "sales",
        header: <Head lines={["Продажи"]} {...onPage} />,
        headerWrap: false,
        numeric: true,
        sortValue: (row) => row.numbers.work?.salesNetMills ?? 0,
        cell: (row) => {
          if (loading) return <Pending />;
          const work = row.numbers.work;
          if (!work) return <Dash hint="Смен не было" />;
          return (
            <WithDelta change={change(work.salesNetMills, work.previous?.salesNetMills)}>
              <Money mills={work.salesNetMills} strong />
            </WithDelta>
          );
        },
      },
      {
        key: "hour",
        header: <Head lines={["В час"]} {...onPage} />,
        headerWrap: false,
        numeric: true,
        sortValue: (row) => row.numbers.work?.perHourMills ?? null,
        cell: (row) => {
          if (loading) return <Pending />;
          const work = row.numbers.work;
          if (!work || work.perHourMills === null) return <Dash hint="Смен не было" />;
          return (
            <WithDelta change={change(work.perHourMills, work.previous?.perHourMills, work.previous?.salesNetMills)}>
              <Money mills={work.perHourMills} />
            </WithDelta>
          );
        },
      },
      {
        key: "pace",
        header: <Head lines={["Темп", "за 10 мин"]} {...perShift} />,
        headerWrap: false,
        numeric: true,
        hint: PERIOD_PACE_HINT,
        sortValue: (row) => shiftPace(row.numbers.pace),
        sortFirst: "desc",
        cell: (row) => {
          if (loading) return <Pending />;
          if (list.quality === "failed") return <Dash hint="Hub не ответил" />;
          if (isQuiet(row)) return <Dash hint="Смен не было" />;
          if (row.numbers.qualityPending) return <Dash hint="Числа смен ещё считаются" />;
          return <PaceCell numbers={row.numbers.pace} missing="Для части смен нет данных о темпе" />;
        },
      },
      {
        key: "reply",
        header: <Head lines={["Ответ,", "медиана"]} {...perShift} />,
        headerWrap: false,
        numeric: true,
        hint: qualityHint("reply"),
        sortValue: (row) => row.numbers.quality?.replyMedianSeconds ?? null,
        sortFirst: "desc",
        cell: (row) => quality(row, (value) => {
          const text = formatReplyMedian(value.replyMedianSeconds);
          const slow = crowd && value.replyMedianSeconds !== null && team.replyMedianSeconds !== null
            && value.replyMedianSeconds >= 2 * team.replyMedianSeconds && value.replyMedianSeconds >= 120;
          return slow ? <Mark hint={`Вдвое дольше середины команды (${formatReplyMedian(team.replyMedianSeconds)})`}>{text}</Mark> : text;
        }),
      },
      {
        key: "unanswered",
        header: <Head lines={["Без ответа", "к концу"]} {...perShift} />,
        headerWrap: false,
        numeric: true,
        hint: qualityHint("unanswered"),
        sortValue: (row) => row.numbers.quality?.unansweredAtEnd ?? null,
        sortFirst: "desc",
        cell: (row) => quality(row, (value) => {
          const text = formatUnanswered(value.unansweredAtEnd, { average: true });
          const many = crowd && value.unansweredAtEnd !== null && team.unansweredAtEnd !== null
            && value.unansweredAtEnd >= 3 && value.unansweredAtEnd >= 2 * Math.max(team.unansweredAtEnd, 1);
          return many ? <Mark hint={`Вдвое больше середины команды (${formatUnanswered(team.unansweredAtEnd, { average: true })})`}>{text}</Mark> : text;
        }),
      },
      {
        key: "ai",
        header: <Head lines={["ИИ без", "правки"]} {...perShift} />,
        headerWrap: false,
        numeric: true,
        hint: qualityHint("aiUnedited"),
        sortValue: (row) => row.numbers.quality?.aiUneditedShare ?? null,
        sortFirst: "desc",
        cell: (row) => quality(row, (value) => formatAiUnedited(value.aiUneditedShare)),
      },
    ];
    if (isOwner) {
      columns.push({
        key: "spend",
        header: <Head lines={["Траты", "на ИИ"]} {...(page ? { sub: "все страницы" } : {})} />,
        headerWrap: false,
        numeric: true,
        hint: "Сколько стоили запросы человека к ИИ за дни периода, по всем страницам и всем его входам",
        sortValue: (row) => row.numbers.aiSpendMicroUsd ?? null,
        sortFirst: "desc",
        cell: (row) => {
          if (row.numbers.aiSpendMicroUsd === undefined) return list.spend === "failed" ? <Dash hint="Hub не ответил" /> : <Pending />;
          return row.numbers.aiSpendMicroUsd === null ? <Dash hint="Запросов к ИИ не было" /> : <Money microUsd={row.numbers.aiSpendMicroUsd} />;
        },
      });
    }
    return columns;
  }, [isOwner, list.quality, list.spend, loading, crowd, comparable, team.replyMedianSeconds, team.unansweredAtEnd, versus, page]);
}

function HowItCounts({ versus }: { versus: string }) {
  return (
    <Disclosure summary="Как это считается" className="people-help">
      <p>
        Строка: человек из реестра людей, со всеми его входами в Hub; числа его входов складываются. График, рабочие страницы и
        условия меняют в карточке человека, во вкладке «График и условия». Входы, доступ к страницам и права меняют в Hub, в «Людях».
      </p>
      <p>
        Hub засчитывает работу в расширении от {formatDuration(CHATTER_SHIFT_MIN_WORKED_MINUTES)} и {CHATTER_SHIFT_MIN_MESSAGES} сообщений
        или короткую смену со сданным отчётом. Точка рядом с именем тоже по сменам, не по открытому расширению. «В сети»: последний раз,
        когда работал любой вход человека.
      </p>
      <p>
        Продажи: деньги после комиссии площадки за смены, на страницах, где человек писал. Если страницу вели двое, продажа у того,
        кто последним писал фану; если не писал никто, она видна у обоих. Поэтому строки «Итого» нет: сумма была бы больше настоящей.
      </p>
      <p><b>{PACE_LABEL}.</b> {PERIOD_PACE_HINT} В строке человека учитываем все его входы в Hub.</p>
      <p><b>{METRICS.reply.label}.</b> {METRICS.reply.hint}</p>
      <p><b>{METRICS.unanswered.label}.</b> {METRICS.unanswered.hint}</p>
      <p><b>{METRICS.aiUnedited.label}.</b> {METRICS.aiUnedited.hint}</p>
      <p>Медиану ответа, число фанов без ответа и долю ИИ без правки усредняем по завершённым сменам. Изменение {versus} показано для сравнения. Для расчёта оплаты его не используют.</p>
    </Disclosure>
  );
}
