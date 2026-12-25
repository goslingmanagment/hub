import { useMemo, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { Button, EmptyState, ErrorState, LinkButton, Notice, Skeleton } from "@agency_hub_core/ui";
import { formatDay, formatDayRange } from "@agency_hub_core/ui/format";
import { addDays, daysInRange } from "@agency_hub_core/ui/moscow";
import { currentWeek, stepWeek, withPeriod } from "@agency_hub_core/ui/period";
import { liveLogins, personOfLogin } from "@agency_hub_core/ui/people/registry";
import { periodWords } from "@agency_hub_core/ui/people/words";
import { useSectionPath } from "@/shared/links";
import { usePeopleIndex, useTeamPeople } from "@/shared/people";
import { useWorkboardNav } from "@/shared/nav";
import { placeNotes } from "@/shared/reportNotes";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { ShiftsTabs } from "@/shared/ShiftsTabs";
import { part, PartPlace } from "@/shared/part";
import { usePageFilter } from "@/shared/usePageFilter";
import { usePeriod } from "@/shared/usePeriod";
import { useMe } from "@/shared/useMe";
import { sentence } from "@/shared/words";
import { AuthorlessLine } from "./Authorless.js";
import { AUTHORSHIP_MAX_DAYS, SHIFTS_MAX_DAYS, buildModel, shiftsWindow, useShiftNotes, useShiftsPeriod } from "./data.js";
import { HowItCounts } from "./HowItCounts.js";
import { NowOnShift } from "./NowOnShift.js";
import "./shifts.css";

const StudioSales = part(() => import("./StudioSales"));

/** The screen with the part it draws first, for whoever loads it on use: one wait, not one after another. */
export async function shiftsReady() {
  await StudioSales.load();
  return { default: ShiftsScreen };
}

/**
 * The viewer's own logins, for `?mine=1` («Мои смены» of the owner or a team
 * lead: Смены of one person, not a second screen): every live login of the
 * person holding theirs, or their own login alone. Null while not asked.
 */
function useOwnLogins(mine: boolean): ReadonlySet<number> | null {
  const { user } = useMe();
  const people = useTeamPeople({ enabled: mine });
  return useMemo(() => {
    if (!mine || !user) return null;
    const person = personOfLogin(people.data?.people ?? [], user.id);
    return new Set(person ? liveLogins(person).map((login) => login.userId) : [user.id]);
  }, [mine, people.data, user]);
}

/**
 * Смены — the home of Workboard (spec §4.1): who is on a shift now, the period
 * by chatter × day, and the journal of every shift (what waits is «Ждут вас»).
 * Every shift (a row, a cell, the «now» row) opens its review. Read-only.
 * `?mine=1`: only the viewer's own shifts (their «Мои смены», one screen).
 */
export function ShiftsScreen({ home = false }: { home?: boolean } = {}) {
  const calendar = usePeriod(home);
  const { spec, period, today } = calendar;
  const { page, setPage } = usePageFilter();
  const { isOwner } = useMe();
  const shifts = useSectionPath("shifts");
  const location = useLocation();
  const [search] = useSearchParams();
  const window = useMemo(() => shiftsWindow(period), [period]);
  const { sales, numbers } = useShiftsPeriod({ window, period, page, current: period.current });
  const mine = !home && search.get("mine") === "1";
  const own = useOwnLogins(mine);
  const people = usePeopleIndex();
  const full = useMemo(
    () => (sales.data ? buildModel(sales.data, numbers.data, window, people, page === null) : undefined),
    [sales.data, numbers.data, window, people, page],
  );
  const model = useMemo(() => (full && own ? {
    ...full,
    chatters: full.chatters.filter((row) => row.userId !== null && own.has(row.userId)),
    journal: full.journal.filter((shift) => own.has(shift.userId)),
  } : full), [full, own]);
  // What stands between a day's shifts and the report it is paid by, under the day's last shift (shared/reportNotes.ts):
  // Hub answers the owner of everyone's days and anyone else of their own, so a team lead asks only on their own shifts.
  // Whether the rule is on the menu's read says too, and first: the notes are asked for beside the shifts, not after them.
  const nav = useWorkboardNav();
  const ruleFrom = nav.data?.ruleFrom ?? sales.data?.ruleFrom ?? null;
  const dayNotes = useShiftNotes(window, page, ruleFrom !== null && (isOwner || mine));
  const notes = useMemo(() => placeNotes(model?.journal ?? [], dayNotes), [model, dayNotes]);
  const everyone = new URLSearchParams(location.search);
  everyone.delete("mine");

  const quality = numbers.data ? "ready" : numbers.isError ? "failed" : "loading";
  const authorshipDays = Math.min(AUTHORSHIP_MAX_DAYS, daysInRange(period.from, today));
  const empty = model !== undefined && model.journal.length === 0 && model.chatters.length === 0;
  // The whole period lies before Hub began counting shifts: nothing to show, nothing to compare.
  const beforeCounting = model !== undefined && model.knownSince !== null && window.to < model.knownSince;
  // A period longer than Hub reads, whose days cut off all lie before Hub counted.
  const cutBeforeCounting = window.clipped && model !== undefined && model.knownSince !== null && addDays(window.from, -1) < model.knownSince;

  // The comparison is said once, here.
  let meta: ReactNode;
  // Before Hub counted: the empty state says it once, the header says nothing to compare.
  if (beforeCounting) meta = <span />;
  else if (model && !model.comparable) {
    // Of thirty days the ones before may be of before the rule, which are not compared with (`useAnswerOrAsk`).
    meta = <span>{model.knownSince !== null && model.knownSince >= addDays(window.from, -window.days) ? `Сравнения нет: Hub считает смены с ${formatDay(model.knownSince)}` : "Сравнения нет"}</span>;
  } else if (spec.kind === "week" && period.current) meta = <span>Эта неделя · сравнение с {period.previousLabel} на это же время</span>;
  else meta = <span>Сравнение с {period.previousLabel}</span>;

  // What stands in the table's place when it has nothing to show.
  let instead: ReactNode;
  if (sales.isError && !sales.data) {
    instead = <ErrorState onRetry={() => void sales.refetch()} retrying={sales.isFetching} />;
  } else if (empty && beforeCounting) {
    const thisWeek = withPeriod(new URLSearchParams(location.search), currentWeek(today)).toString();
    instead = (
      <EmptyState
        title={`Hub считает смены с ${formatDay(model.knownSince!)}`}
        action={<LinkButton to={{ pathname: location.pathname, search: thisWeek }}>К этой неделе</LinkButton>}
      >
        Раньше этого дня расширение ChatGoose не сообщало Hub о работе чаттеров, поэтому смен здесь нет.
      </EmptyState>
    );
  } else if (empty) {
    const words = periodWords(period);
    const previousWeek = spec.kind === "week" ? withPeriod(new URLSearchParams(location.search), stepWeek(spec, -1, today)).toString() : null;
    instead = mine ? (
      <EmptyState
        title={`У вас ${words} смен нет`}
        action={<LinkButton to={{ pathname: shifts, search: everyone.toString() }}>Все смены</LinkButton>}
      />
    ) : page !== null ? (
      <EmptyState
        title={`На ${page} ${words} смен нет`}
        action={<Button onClick={() => setPage(null)}>Показать все страницы</Button>}
      >
        На этой странице никто не работал в расширении ChatGoose столько, чтобы это стало сменой.
      </EmptyState>
    ) : (
      <EmptyState
        title={`${words[0]!.toUpperCase()}${words.slice(1)} смен нет`}
        action={previousWeek ? <LinkButton to={{ pathname: location.pathname, search: previousWeek }}>Показать прошлую неделю</LinkButton> : undefined}
      >
        Никто не работал в расширении ChatGoose, или у чаттеров ещё старая версия расширения.
      </EmptyState>
    );
  }

  const body = (
    <PartPlace fallback={<Skeleton height={400} radius={16} />}>
      <StudioSales model={model} home={home} mine={mine} page={page} period={calendar} notes={notes}
        now={sales.data?.serverNow} quality={quality} retry={() => void numbers.refetch()} busy={numbers.isFetching}
        empty={instead} />
    </PartPlace>
  );
  if (home) {
    return (
      <>
        {window.clipped && !cutBeforeCounting && (
          <Notice title={`Продажи и смены за последние ${SHIFTS_MAX_DAYS} дн. периода`}>{formatDayRange(window.from, window.to)}</Notice>
        )}
        {body}
      </>
    );
  }
  return (
    <>
      <ScreenHeader
        title="Смены"
        period
        pageFilter
        meta={meta}
        tabs={<ShiftsTabs />}
      />
      <div className="wb-content shifts">
        {search.get("noreport") === "1" && <Notice title="Смены для отчёта нет">Отчёт открывается из строки смены.</Notice>}
        {mine && (
          <p className="shifts-mine">
            Только ваши смены.{" "}
            <Link className="ui-link" to={{ pathname: shifts, search: everyone.toString() }}>Все смены</Link>
          </p>
        )}
        <div className="shifts-top">
          {/* What waits has one place, «Ждут вас» with its number in the menu: no line of it here. */}
          <NowOnShift page={page} only={own} held={{ sales, window }} />
        </div>
        {/* Cut off only days before Hub counted: the header's «Hub считает смены с …» says it all, no advice to pick them. */}
        {window.clipped && model !== undefined && !cutBeforeCounting && (
          <Notice title={`Hub считает смены не больше чем за ${SHIFTS_MAX_DAYS} день`}>
            Чтобы увидеть {formatDayRange(period.from, addDays(window.from, -1))}, выберите эти дни отдельно. Сейчас показаны
            {" "}{sentence(formatDayRange(window.from, window.to))}
          </Notice>
        )}
        {body}
        <div className="shifts-foot">
          {!mine && <AuthorlessLine days={authorshipDays} page={page} enabled={period.current} partial={authorshipDays < period.shownDays} drawn={model !== undefined || sales.isError} />}
          <HowItCounts page={page} ruleFrom={ruleFrom} />
        </div>
      </div>
    </>
  );
}
