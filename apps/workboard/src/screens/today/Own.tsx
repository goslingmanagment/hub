import { PackageCheck } from "lucide-react";
import { Link } from "react-router";
import { Badge, Disclosure, Duration, EmptyState, Facts, LinkButton, Money, Skeleton, Tooltip, type FactItem } from "@agency_hub_core/ui";
import { formatDateTime, formatTimeOfDay } from "@agency_hub_core/ui/format";
import { addDays, moscowToday } from "@agency_hub_core/ui/moscow";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { shiftPauseText } from "@agency_hub_core/ui/shiftLive";
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { Keep } from "@/shared/Keep";
import { useJournalPaint } from "@/shared/journalPaint";
import { perHourMills } from "@/shared/metrics";
import { ShiftLive } from "@/shared/ShiftLive";
import { useWorkboardNav } from "@/shared/nav";
import { useMe } from "@/shared/useMe";
import { MyMoneyBlock } from "../my-shifts/MyMoney";
import { PeriodQualityLine } from "../my-shifts/MyQuality";
import { reportStepOf, rowsOf, todayShiftsOf, type MyShiftRow, type ReportStep } from "../my-shifts/model";
import { MyMatters, useMyMatters } from "../waiting/MyMatters";
import { WEEK_DAYS, useToday, useTodayNumbers, useTodayShifts } from "./data";
import { MyPotsBlock } from "./MyPots";
import { Balance } from "./Balance";
import { useLastSeen } from "./lastSeen";
import type { Days } from "./personalMetrics";
// The quality line's look (`mys-quality`) is «Мои смены»'s own.
import "../my-shifts/my-shifts.css";

/**
 * «Сегодня» of the person who works shifts (products plan §2.3, §3): «От прошлой смены» (a colleague's comment for the
 * next shift on the person's pages, the customs to give), «Моя смена» (the one going on or the last: hours, the sales by
 * the rule and the report's number — two named numbers — what waits for the person now while it goes on, `ShiftLive`,
 * and its report), «Ждут вас» (the first lines), «Неделя» (the
 * person's own numbers, the team's average beside the quality ones; never a list of people, never pay), «Мои деньги»
 * (only with the person's switch), «Общак» (the person's own share of the pots, for everyone: base, never pay).
 */

type Today = KernelOperationResponse<"workboardToday">;

const STEP_TONE: Record<ReportStep["tone"], "warning" | "success" | "info" | "off"> = { warn: "warning", good: "success", live: "info", quiet: "off" };

/**
 * A board's report in the words of «Мои смены» (`reportStepOf`: the board's phase too, «Подтвердите отчёт» is never a
 * green «Сдан») and its one button; `when` — an older shift's label, before its words.
 */
function BoardStep({ row, shiftId, when, simple = false }: { row: MyShiftRow; shiftId: number; when?: string; simple?: boolean }) {
  const step = reportStepOf(row);
  const action = simple && row.hub?.phase === "confirm" ? "Подтвердить отчёт" : step.action;
  if (simple && when && action) {
    return (
      <Link to={`/report/${shiftId}`} className="today-previous wt-link">
        <span>{action}</span>
        <span className="ui-muted">{when}</span>
      </Link>
    );
  }
  return (
    <div className="today-report">
      {when !== undefined && <span className="today-report__words">{when}</span>}
      {(!simple || step.action === null || step.tone === "good" || row.hub?.phase === "fixing") && <Badge tone={STEP_TONE[step.tone]} bare>{step.words}</Badge>}
      {step.action === null && step.note !== null && <span className="today-report__words">{step.note}</span>}
      {step.action !== null && step.progress !== undefined && <span className="today-report__words">{step.progress}</span>}
      {/* One accent on «Сегодня»: an older shift's step is a quiet button, its dot and words carry the urgency. */}
      <Tooltip content={step.action === null ? "" : step.note ?? ""}>
        <LinkButton size="sm" variant={step.action !== null && when === undefined ? "primary" : "secondary"} to={`/report/${shiftId}`}>{action ?? "Отчёт"}</LinkButton>
      </Tooltip>
    </div>
  );
}

/** The report of the shift, in the words of the board (with the switch) or of the old way (the post). */
function ReportState({ row, simple }: { row: MyShiftRow; simple: boolean }) {
  const { test } = useMe();
  if (row.hub !== null) return <BoardStep row={row} shiftId={row.hub.shiftId} simple={simple} />;
  const words: Record<MyShiftRow["state"], string> = {
    posted: "Пост в «Отчётности» отправлен",
    draft: "Отчёт собран: проверьте его и отправьте пост",
    missing: "Отчёта нет: попросите в чате /smena",
    ongoing: "Смена идёт: отчёт соберут в конце",
    // The test team's reports are none (the ledger does not know it), never «not come».
    unknown: test ? "В тестовой команде отчёты сдают доской" : "Отчёты сейчас не пришли",
    other: row.report?.status ?? "",
    due: "Сдайте смену",
    handed: "Сдан",
  };
  return <p className="today-report__words">{words[row.state]}</p>;
}

function MyShift({ rows, loading, failed, simple = false }: {
  rows: readonly MyShiftRow[] | undefined; loading: boolean; failed: boolean; simple?: boolean;
}) {
  // The shift going on or the last, and an older one whose report waits for the person: a new shift never hides it.
  const { row, waiting } = todayShiftsOf(rows ?? []);
  const quickReport = simple && row?.hub && row.state === "ongoing" && row.hub.phase !== "checking" && row.hub.phase !== "confirm"
    ? row.hub.shiftId : null;
  let body;
  // In the working row: about what a shift going on takes, for a first visit, which knows no height (Keep).
  if (loading) body = <Skeleton height={simple ? 228 : 96} radius={8} />;
  else if (failed) body = <p className="ui-muted">Смены не пришли. Спросим Hub снова через минуту.</p>;
  else if (row === null || row.shift === null) {
    body = (
      <EmptyState title="Смен пока нет">
        Смена начнётся сама, когда вы начнёте работать в чатах в расширении ChatGoose.
      </EmptyState>
    );
  } else {
    const shift = row.shift;
    const when = row.when;
    const pause = shiftPauseText(shift);
    body = (
      <>
        <p className="today-shift__when">
          {shift.ongoing ? <>Идёт с {formatTimeOfDay(shift.startedAt)}{pause !== null && `, ${pause}`}</> : <>Последняя: {when.label}</>}
          {!simple && <> · <Duration minutes={shift.workedMinutes} /></>}
          {shift.pages.length > 0 && <span className="ui-muted"> · {shift.pages.join(", ")}</span>}
        </p>
        <dl className="today-shift__sums">
          {simple && <div>
            <dt>В работе</dt>
            <dd><Duration minutes={shift.workedMinutes} /></dd>
          </div>}
          <div>
            <dt>
              <Tooltip content="Продажи смены по правилу «чья продажа»: так их видит Hub, пока смена не сдана.">
                {simple ? <><span className="today-shift__label">Продажи по правилу</span><span className="today-shift__short">По правилу</span></> : "По правилу"}
              </Tooltip>
            </dt>
            <dd><Money mills={row.ruleMills ?? 0} /></dd>
          </div>
          {(!simple || row.totalMills !== null) && <div>
            <dt>
              <Tooltip content="Число отчёта: сданного, отправленного поста или собранного черновика. По нему считают деньги.">
                {simple && row.preliminary ? <span>Черновик<span className="today-shift__label"> отчёта</span></span> : "По отчёту"}
              </Tooltip>
            </dt>
            <dd>
              {row.totalMills === null ? <span className="ui-muted">отчёта нет</span> : <Money mills={row.totalMills} strong />}
              {!simple && row.preliminary && <span className="ui-muted"> предварительно</span>}
            </dd>
          </div>}
        </dl>
        <ShiftLive hasOngoing={shift.ongoing} shiftKey={row.key} startedAt={shift.startedAt} simple={simple} />
        {quickReport === null && (!simple || row.hub !== null || row.state !== "ongoing") && <ReportState row={row} simple={simple} />}
        {waiting.map((one) => <BoardStep key={one.key} row={one} shiftId={one.hub!.shiftId} when={one.when.label} simple={simple} />)}
      </>
    );
  }
  return (
    <section className="today-card" aria-labelledby="today-shift">
      <div className="today-shift__head">
        <h2 className="today-card__title" id="today-shift">Моя смена</h2>
        <Link className="wt-link today-card__more" to="/shifts/mine">Все смены</Link>
        {quickReport !== null && <LinkButton size="sm" variant="primary" to={`/report/${quickReport}`}>Отчёт</LinkButton>}
      </div>
      {body}
      {simple && <ShiftNotes />}
    </section>
  );
}

/** No empty handover panel. A ready order opens directly and colleagues' words stay available in one line. */
function ShiftNotes() {
  const today = useToday();
  const notes = today.data?.handover ?? [];
  const orders = today.data?.customsToGive ?? [];
  if (today.isPending) return <Skeleton height={20} />;
  return (
    <>
      {today.isError && <p className="ui-muted">{today.data ? "Кастомы и заметки не обновились." : "Не удалось загрузить кастомы и заметки."}</p>}
      {orders.length > 0 && <div className="today-ready">
        <PackageCheck size={16} aria-hidden /> Отдать фану
        {orders.slice(0, 3).map((order) => (
          <Link className="wt-link" key={order.code} to={`/customs/${order.code}`}>
            {[order.code, order.fanName, order.pageLabel].filter(Boolean).join(" · ")}
          </Link>
        ))}
        {orders.length > 3 && <Link className="wt-link" to="/customs">Ещё {orders.length - 3}</Link>}
      </div>}
      {notes.length > 0 && (
        <Disclosure className="today-notes" summary={<>
          <span className="today-notes__who">{notes.length === 1 ? [notes[0]!.person.name, ...notes[0]!.pages].join(" · ") : `Заметки · ${notes.length}`}</span>
          <span className="today-notes__sample">{notes[0]!.comment}</span>
        </>}>
          {notes.map((one) => <div key={one.shiftId}>
            <span className="ui-muted">{[one.person.name, ...one.pages, formatDateTime(one.endedAt)].join(" · ")}</span>
            <p className="today-list__note">{one.comment}</p>
          </div>)}
        </Disclosure>
      )}
    </>
  );
}

/** The new personal home puts a small working row ahead of the historical charts. */
export function PersonalWork({ days }: { days: Days }) {
  const shifts = useTodayShifts();
  useJournalPaint("today", shifts.data !== undefined && !shifts.isPlaceholderData);
  const today = moscowToday();
  const { list, matters, personal } = useMyMatters(false);
  const waits = useLastSeen("inbox", list.isPending ? null
    : matters.length === 1 ? "one" : matters.length === 0 && personal && !list.isError ? "none" : "many");
  return (
    <div className="today-work" data-inbox={waits ?? "many"}>
      <Keep name="today/shift">
        <MyShift rows={shifts.data && rowsOf(shifts.data.rows)} loading={shifts.isPending} failed={shifts.isError && !shifts.data} simple />
      </Keep>
      <Balance days={days} window={{ from: addDays(today, 1 - days), to: today }} />
      <Keep name="today/inbox" waiting={list.isPending}><div className="today-card today-inbox"><MyMatters /></div></Keep>
    </div>
  );
}

function FromLastShift({ today }: { today: Today | undefined }) {
  const handover = today?.handover ?? [];
  const customs = today?.customsToGive ?? [];
  return (
    <section className="today-card" aria-labelledby="today-handover">
      <h2 className="today-card__title" id="today-handover">От прошлой смены</h2>
      {today === undefined ? <Skeleton height={48} radius={8} /> : handover.length === 0 && customs.length === 0 ? (
        <p className="ui-muted">Комментариев к смене нет, кастомов к отдаче нет.</p>
      ) : (
        <ul className="today-list">
          {handover.map((one) => (
            <li key={one.shiftId} className="today-list__row today-list__row--note">
              <span className="today-list__who">{one.person.name}<span className="ui-muted"> · {one.pages.join(", ")} · до {formatTimeOfDay(one.endedAt)}</span></span>
              <span className="today-list__note">«{one.comment}»</span>
            </li>
          ))}
          {customs.length > 0 && (
            <li className="today-list__row">
              <span className="today-list__who">
                {customs.length} {ruPlural(customs.length, "кастом снят", "кастома сняты", "кастомов сняты")}: отдайте фану
              </span>
              <span className="today-list__links">
                {customs.slice(0, 4).map((order) => (
                  <Link key={order.code} className="wt-link" to={`/customs/${order.code}`}>{order.code}{order.fanName ? `, ${order.fanName}` : ""}</Link>
                ))}
                {customs.length > 4 && <Link className="wt-link" to="/customs">ещё {customs.length - 4}</Link>}
              </span>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function Week({ rows, totals, loading, failed }: {
  rows: readonly MyShiftRow[] | undefined;
  /** Hub's totals of the week (`stats.totals`): with the money the rule gives with no shift. */
  totals: { salesNetMills: number; withoutShiftNetMills?: number | undefined } | undefined;
  loading: boolean;
  failed: boolean;
}) {
  const numbers = useTodayNumbers();
  const shifts = (rows ?? []).filter((row) => row.shift !== null);
  const worked = shifts.reduce((sum, row) => sum + (row.workedMinutes ?? 0), 0);
  // Per hour is the shifts' sales over their hours; the total counts the money with no shift too.
  const rule = shifts.reduce((sum, row) => sum + (row.ruleMills ?? 0), 0);
  const offShift = totals?.withoutShiftNetMills ?? 0;
  const total = totals?.salesNetMills ?? rule + offShift;
  const perHour = perHourMills(rule, worked);
  const items: FactItem[] = [
    { label: "Смен", value: String(shifts.length) },
    { label: "Часов", value: <Duration minutes={worked} /> },
    {
      label: "Продажи по правилу",
      value: offShift > 0
        ? <span className="today-week__total"><Money mills={total} /><span className="ui-muted"> из них вне смены: <Money mills={offShift} /></span></span>
        : <Money mills={total} />,
      hint: "Продажи ваших смен по правилу «чья продажа» и ваши продажи вне смены по решению. Суммы отчётов в «Смены → Мои».",
    },
    { label: "В час", value: perHour === null ? <span className="ui-muted">пока нет</span> : <Money mills={perHour} />, hint: "Продажи смен по правилу за час работы, паузы не считаются. Продажи вне смены сюда не входят." },
  ];
  return (
    <section className="today-card today-card--wide today-week" aria-labelledby="today-week">
      <h2 className="today-card__title" id="today-week">Неделя<span className="today-card__sub"> · последние {WEEK_DAYS} дней</span></h2>
      {loading ? <Skeleton height={56} radius={8} /> : failed ? (
        <p className="ui-muted">Смены не пришли. Спросим Hub снова через минуту.</p>
      ) : shifts.length === 0 && offShift === 0 ? (
        <p className="ui-muted">За неделю смен нет.</p>
      ) : (
        <>
          <Facts items={items} layout="stacked" columns={4} label="Неделя" className="today-week__facts" />
          {numbers.data && <PeriodQualityLine answer={numbers.data} />}
        </>
      )}
    </section>
  );
}

/**
 * The person's own day. A leader with no shift of their own this week and no money of the week with no shift sees none
 * of it (their «Ждут вас» is «Решить») but «Общак»: a pot's participants are its page's workers, shifts or not. A read
 * that failed is said, never taken for an empty week. A leader who never had a shift (the menu's read says) is not asked for.
 */
export function OwnToday({ leader }: { leader: boolean }) {
  const nav = useWorkboardNav();
  const shifts = useTodayShifts(WEEK_DAYS, undefined, false, !leader || nav.data?.hasOwnShifts === true || (nav.isError && !nav.data));
  const today = useToday();
  const rows = shifts.data ? rowsOf(shifts.data.rows) : undefined;
  const works = (rows ?? []).some((row) => row.shift !== null);
  const offShift = (shifts.data?.stats.totals.withoutShiftNetMills ?? 0) > 0;
  const failed = shifts.isError && !shifts.data;
  const week = { from: addDays(moscowToday(), -(WEEK_DAYS - 1)), to: moscowToday() };
  if (leader && !works && !offShift && !failed) return <div className="today-grid"><div className="today-money"><MyPotsBlock window={week} /></div></div>;
  return (
    <div className="today-grid today-grid--own">
      {leader && <h2 className="today-part">Ваши смены</h2>}
      <FromLastShift today={today.data} />
      <MyShift rows={rows} loading={shifts.isPending} failed={failed} />
      {!leader && <div className="today-card today-card--waiting"><MyMatters /></div>}
      <Week rows={rows} totals={shifts.data?.stats.totals} loading={shifts.isPending} failed={failed} />
      <div className="today-money"><MyMoneyBlock window={week} accruedLabel={`Начислено за ${WEEK_DAYS} дней`} /></div>
      <div className="today-money"><MyPotsBlock window={week} /></div>
    </div>
  );
}
