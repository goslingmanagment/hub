import { useState } from "react";
import { Link } from "react-router";
import { addDays, moscowDayOf } from "@agency_hub_core/ui/moscow";
import { beta } from "@/app/edition";
import { useQuery } from "@tanstack/react-query";
import { isMatterInfoKind, waitingGroupOf, type KernelOperationResponse } from "@agency_hub_core/contracts";
import { Duration, Hint, Skeleton } from "@agency_hub_core/ui";
import { formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { shiftPauseText } from "@agency_hub_core/ui/shiftLive";
import { ShiftLink } from "@/shared/links";
import { mattersListQuery } from "@/shared/myMatters";
import { useMe } from "@/shared/useMe";
import { boardNumbers, useCustomBoard } from "../customs/data";
import { titleLink } from "../waiting/links";
import { MyMatters } from "../waiting/MyMatters";
import { useNewcomers } from "../team/Newcomers";
import { useToday } from "./data";

/**
 * «Сегодня» of whoever leads a team (products plan §2.3, §3): the owner every team (the teams without a lead named at
 * the top: their matters are his), a team lead and a chatter who leads by the records their teams. Who is on a shift,
 * whom the schedule names and is not on one, the reports that wait, what to decide, yesterday's shifts without a note,
 * customs by the board's three numbers, the schedule's gaps of the next three days. A lead's first days: the card «Первый день». Hub cuts
 * all of it to the viewer's teams (`workboardToday`); no money of people anywhere.
 */

type Team = NonNullable<KernelOperationResponse<"workboardToday">["team"]>;

const MINUTE = 60_000;

/** «Что вы решаете» (products plan §11 p.1): everything about the chats' work that is not the agency's money. */
const DECIDES = [
  "Чья продажа, когда чаттеры не договорились",
  "Несогласие чаттера с правкой Генгара",
  "Подмена и опоздание",
  "Вопросы чаттеров: скидка, бесплатная отправка, цена кастома",
  "Карточка кастома и отдача в съёмку",
];

function FirstDay({ team }: { team: Team }) {
  const names = team.teams.map((one) => one.name);
  return (
    <section className="today-card today-card--wide today-first" aria-labelledby="today-first">
      <h2 className="today-card__title" id="today-first">Первый день</h2>
      <div className="today-first__cols">
        <div>
          <h3 className="today-first__head">Ваши команды</h3>
          {names.length === 0 ? <p>Вам пока не назначили команду. Это делает владелец.</p> : <p>{names.join(", ")}</p>}
        </div>
        <div>
          <h3 className="today-first__head">Что вы решаете</h3>
          <ul className="today-first__list">{DECIDES.map((line) => <li key={line}>{line}</li>)}</ul>
          <p className="ui-muted">Общак, «мимо площадки», выплаты и ставки решает владелец.</p>
        </div>
        <div>
          <h3 className="today-first__head">С чего начать</h3>
          <ol className="today-first__list">
            <li><Link className="wt-link" to="/waiting">Ждут вас</Link>: что ждёт вашего слова</li>
            <li><Link className="wt-link" to="/shifts">Смены</Link>: кто работал вчера и как</li>
            <li>Разборы вчерашних смен ниже: заметка чаттеру</li>
          </ol>
        </div>
      </div>
    </section>
  );
}

function TeamCard({ team, owner }: { team: Team["teams"][number]; owner: boolean }) {
  return (
    <section className="today-card" aria-label={`Команда ${team.name}`}>
      <h2 className="today-card__title">
        {team.name}
        {owner && <span className="today-card__sub"> · {team.leadName ? `тимлид ${team.leadName}` : "без тимлида"}</span>}
      </h2>
      <h3 className="today-card__head">Сейчас на смене</h3>
      {team.onShift.length === 0 ? <p className="ui-muted">Сейчас никто не на смене.</p> : (
        <ul className="today-list">
          {team.onShift.map((one) => {
            const pause = shiftPauseText({ ...one, ongoing: true });
            return (
              <li key={`${one.userId}:${one.startedAt}`} className="today-list__row">
                <span className="today-list__who">{one.name}</span>
                <span className="today-list__what">
                  с {formatTimeOfDay(one.startedAt)}{pause !== null ? `, ${pause}` : ""}{one.pages.length > 0 ? ` · ${one.pages.join(", ")}` : ""}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {team.absent.length > 0 && (
        <>
          <h3 className="today-card__head today-card__head--bad">По графику должен быть, не вышел</h3>
          <ul className="today-list">
            {team.absent.map((one) => (
              <li key={one.userId} className="today-list__row">
                <span className="today-list__who">{one.name}</span>
                <span className="today-list__what">по графику {one.start}–{one.end}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <h3 className="today-card__head">График на три дня</h3>
      {team.noSchedule ? (
        <p className="ui-muted"><Hint content="Его ставят в карточке человека, вкладка «График».">Графика нет</Hint></p>
      ) : team.gaps.length === 0 ? <p className="ui-muted">Все часы закрыты.</p> : (
        <ul className="today-list">
          {team.gaps.slice(0, 5).map((gap) => (
            <li key={`${gap.day}:${gap.start}`} className="today-list__row">
              <span className="today-list__who">Никого</span>
              <span className="today-list__what">{formatWeekdayDay(`${gap.day}T12:00:00+03:00`)} {gap.start}–{gap.end}</span>
            </li>
          ))}
          {team.gaps.length > 5 && <li className="today-list__row ui-muted">ещё {team.gaps.length - 5} {ruPlural(team.gaps.length - 5, "дыра", "дыры", "дыр")}</li>}
        </ul>
      )}
    </section>
  );
}

/** «Отчёты»: the reports' matters that wait for the viewer (not handed in, to confirm, in dispute), from the one list. */
function Reports() {
  const list = useQuery({ ...mattersListQuery, refetchInterval: MINUTE });
  const reports = (list.data?.matters ?? []).filter((matter) => matter.mine && !isMatterInfoKind(matter.kind) && waitingGroupOf(matter.kind) === "reports");
  return (
    <section className="today-card" aria-labelledby="today-reports">
      <h2 className="today-card__title" id="today-reports">
        Отчёты
        {reports.length > 0 && <Link className="wt-link today-card__more" to="/waiting#reports">все {reports.length}</Link>}
      </h2>
      {list.isLoading ? <Skeleton height={48} radius={8} /> : reports.length === 0 ? <p className="ui-muted">Отчёты в порядке: ничего не ждёт.</p> : (
        <ul className="today-list">
          {reports.slice(0, 4).map((matter) => (
            <li key={matter.id} className="today-list__row">
              {/* The title opens the report, as the names of «Разборы» and «Новички» open theirs. */}
              <span className="today-list__who">{matter.link ? titleLink(matter.link, matter.title) : matter.title}</span>
              <span className="today-list__what">{matter.pageLabels.join(", ")}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Reviews({ reviews }: { reviews: Team["reviews"] }) {
  return (
    <section className="today-card" aria-labelledby="today-reviews">
      <h2 className="today-card__title" id="today-reviews">Разборы<span className="today-card__sub"> · вчера, без заметки</span></h2>
      {reviews.length === 0 ? <p className="ui-muted">Вчерашних смен без заметки нет.</p> : (
        <ul className="today-list">
          {reviews.slice(0, 6).map((one) => (
            <li key={`${one.userId}:${one.startedAt}`} className="today-list__row">
              <ShiftLink userId={one.userId} startedAt={one.startedAt} backLabel="Сегодня" className="today-list__who wt-link">{one.name}</ShiftLink>
              <span className="today-list__what">{formatTimeOfDay(one.startedAt)}–{formatTimeOfDay(one.endedAt)} · <Duration minutes={one.workedMinutes} />{one.pages.length > 0 ? ` · ${one.pages.join(", ")}` : ""}</span>
            </li>
          ))}
          {reviews.length > 6 && <li className="today-list__row"><Link className="wt-link" to="/shifts">ещё {reviews.length - 6} в «Сменах»</Link></li>}
        </ul>
      )}
    </section>
  );
}

function Customs() {
  const board = useCustomBoard(null);
  // The board's three numbers (customs facts spec §13): every live order, the burning, the shot and not given yet.
  const numbers = boardNumbers(board.data?.orders ?? []);
  const open = [
    { id: "live", title: "В работе", count: numbers.live.length },
    { id: "burning", title: "Горят", count: numbers.burning.length },
    { id: "shot", title: "Сняты, не отданы", count: numbers.shotNotGiven.length },
  ];
  const total = numbers.live.length;
  return (
    <section className="today-card" aria-labelledby="today-customs">
      <h2 className="today-card__title" id="today-customs">
        Кастомы
        <Link className="wt-link today-card__more" to="/customs">доска</Link>
      </h2>
      {board.isPending ? <Skeleton height={48} radius={8} /> : board.isError ? <p className="ui-muted">Заказы не пришли.</p> : total === 0 ? <p className="ui-muted">Открытых заказов нет.</p> : (
        <dl className="today-steps">
          {open.map((one) => (
            <div key={one.id} className={one.count === 0 ? "today-steps__one today-steps__one--none" : "today-steps__one"}>
              <dt>{one.title}</dt>
              <dd>{one.count}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** «Новички»: who is in their first week, and who stands on one step of «Начало» two days (the lead's matter). */
function Newcomers() {
  const read = useNewcomers();
  const people = read.data?.newcomers ?? [];
  return (
    <section className="today-card" aria-labelledby="today-newcomers">
      <h2 className="today-card__title" id="today-newcomers">
        Новички
        {people.length > 0 && <Link className="wt-link today-card__more" to="/team/newcomers">все {people.length}</Link>}
      </h2>
      {read.isPending ? <Skeleton height={48} radius={8} /> : read.isError && !read.data ? <p className="ui-muted">Новички не пришли.</p> : people.length === 0 ? (
        <p className="ui-muted">Новичков нет.</p>
      ) : (
        <ul className="today-list">
          {people.slice(0, 4).map((person) => (
            <li key={person.code} className="today-list__row">
              <Link className="today-list__who wt-link" to="/team/newcomers">{person.name}</Link>
              <span className={person.start?.stuck ? "today-list__what today-list__what--bad" : "today-list__what"}>
                {person.start?.stuck ? "стоит на шаге больше двух суток"
                  : person.state === "working" ? `первая неделя, смен ${person.shifts.length}`
                    : person.start ? `«Начало»: ${person.start.done} из ${person.start.total}` : "приглашение не открыто"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const percentOfDay = (hhmm: string) => {
  const [h, min] = hhmm.split(":");
  return (Number(h) * 60 + Number(min)) / 1440 * 100;
};

/** Draw the gaps returned by Today. Future coverage is a schedule, the people at left are live. */
function Coverage({ team, now, owner }: { team: Team; now: string; owner: boolean }) {
  const [offset, set] = useState(0);
  const day = addDays(moscowDayOf(now), offset);
  const clock = formatTimeOfDay(now);
  return (
    <section className="today-card today-card--wide wb-coverage" id="home-schedule">
      <header>
        <h2>Смены команды</h2>
        <div role="group" aria-label="День графика">
          {["Сегодня", "Завтра", formatWeekdayDay(addDays(moscowDayOf(now), 2))].map((label, index) =>
            <button key={index} type="button" aria-pressed={offset === index} onClick={() => set(index)}>{label}</button>)}
        </div>
        <Link to="/shifts/schedule" className="wt-link">Весь график →</Link>
      </header>
      <div className="wb-cover-row wb-cover-legend">
        <span>Команда</span><span>Сейчас на смене</span>
        <div>{["00", "04", "08", "12", "16", "20", "24"].map((hr) => <span key={hr}>{hr}</span>)}</div>
        <span>Свободно · МСК</span>
      </div>
      {team.teams.map((one) => {
        const gaps = one.gaps.filter((g) => g.day === day);
        return (
          <div className="wb-cover-row" key={one.modelId}>
            <div><b>{one.name}</b>{owner && <small>{one.leadName ? "Тимлид · " + one.leadName : "Без тимлида"}</small>}</div>
            <div className="wb-live-names">
              {!one.onShift.length && <span>Сейчас никого</span>}
              {one.onShift.map((s) => {
                const pause = shiftPauseText({ ...s, ongoing: true });
                return <ShiftLink key={s.userId} userId={s.userId} startedAt={s.startedAt} backLabel="Сегодня">
                  <b>{s.name}</b> · {pause ?? "с " + formatTimeOfDay(s.startedAt)}
                  <small>{s.pages.join(", ")}</small>
                </ShiftLink>;
              })}
              {one.absent.map((s) => <span key={s.userId + s.start} className="wb-absent">Не вышел · {s.name} {s.start}–{s.end}</span>)}
            </div>
            <div className="wb-cover-day" data-empty={one.noSchedule || undefined} aria-hidden>
              {gaps.map((gap) => <i key={gap.start} title={gap.start + "–" + gap.end}
                style={{ left: percentOfDay(gap.start) + "%", right: 100 - percentOfDay(gap.end) + "%" }} />)}
              {!offset && <b title={clock + " МСК"} style={{ left: percentOfDay(clock) + "%" }} />}
            </div>
            <div className="wb-gap-list">{one.noSchedule ? "Нет графика" : gaps.length
              ? gaps.map((gap) => <span key={gap.start}>{gap.start}–{gap.end}</span>) : "День закрыт"}</div>
          </div>
        );
      })}
    </section>
  );
}

export function TeamToday() {
  const today = useToday();
  const { isOwner } = useMe();
  const team = today.data?.team ?? null;
  if (today.isPending) return <div className="today-grid"><Skeleton height={160} radius={12} /><Skeleton height={160} radius={12} /></div>;
  if (team === null) return null;
  const unled = isOwner ? team.teams.filter((one) => one.leadName === null) : [];
  return (
    <div className="today-grid">
      {team.firstDay && <FirstDay team={team} />}
      {!beta && unled.length > 0 && (
        <p className="today-unled today-card--wide">
          <Hint content="Их дела решаете вы.">Без тимлида</Hint>: {unled.map((one) => one.name).join(", ")}
        </p>
      )}
      {beta && team.teams.length > 0 && today.data
        ? <Coverage team={team} now={today.data.serverNow} owner={isOwner} />
        : team.teams.map((one) => <TeamCard key={one.modelId} team={one} owner={isOwner} />)}
      <div className="today-card"><MyMatters title="Решить" workboardOnly={isOwner} /></div>
      <Reports />
      <Reviews reviews={team.reviews} />
      <Newcomers />
      <Customs />
    </div>
  );
}
