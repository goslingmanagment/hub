import { ArrowRight, CalendarDays, ChartNoAxesCombined, ChevronRight, MessageSquareText, Users } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { formatDuration, formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { useEffect } from "react";
import "@/studio/studio.css";
import { useOwnName, useWaitingCount } from "@/shared/identity";
import { shiftPath, useBackState } from "@/shared/links";
import { useMe } from "@/shared/useMe";
import { previewId } from "@/app/edition";
import { rowsOf, todayShiftsOf } from "../my-shifts/model";
import { useToday, useTodayShifts } from "./data";
import "./home.css";

export default function HomeHeader({ team: leadsTeam, both }: { team: boolean; both: boolean }) {
  const { isOwner, user } = useMe();
  const [params] = useSearchParams();
  const other = new URLSearchParams(params);
  other.set("home", leadsTeam ? "mine" : "team");
  const waiting = useWaitingCount(leadsTeam, isOwner);
  const name = useOwnName();
  const { back } = useBackState("Сегодня");
  const home = useToday();
  const journal = useTodayShifts();
  const teams = home.data?.team?.teams;
  const live = new Set(teams?.flatMap((one) => one.onShift.map((shift) => shift.userId))).size;
  const current = journal.data && todayShiftsOf(rowsOf(journal.data.rows)).row?.shift;
  const who = current?.userId ?? user?.id;
  const handover = (home.data?.handover.length ?? 0) + (home.data?.customsToGive.length ?? 0);
  const date = formatWeekdayDay(new Date());
  const status = leadsTeam
    ? teams && `${live} ${ruPlural(live, "чаттер", "чаттера", "чаттеров")} на смене`
    : current &&
      `${current.ongoing ? "На смене" : "Последняя смена, " + formatWeekdayDay(current.startedAt)} · ${formatDuration(current.workedMinutes)}`;
  useEffect(() => {
    document.title = (previewId !== null && name ? name + " · Только просмотр — " : "") + "Сегодня — Workboard β";
  }, [name]);
  return (
    <header className="wb-studio wb-today-intro">
      <div className="intro">
        <div>
          <h1>{leadsTeam ? "Команда сегодня" : name ? `Привет, ${name}!` : "Сегодня"}</h1>
          {leadsTeam ? (
            <div className="status">
              <i className={live ? "dot mint" : "dot blue"} />
              {home.data && (
                <>
                  {formatTimeOfDay(home.data.serverNow)} МСК
                  <span className="sep" />
                </>
              )}
              {status || date}
            </div>
          ) : (
            <Link to="/shifts/mine" className="status">
              <i className={current?.ongoing ? "dot mint" : "dot blue"} />
              {status || date}
              <ChevronRight size={14} />
            </Link>
          )}
        </div>
        <div className="actions">
          {both && (
            <Link className="btn quiet" to={{ search: "?" + other }}>
              {leadsTeam ? "Мои показатели" : "Вся команда"}
            </Link>
          )}
          {leadsTeam ? (
            <>
              {teams?.length ? (
                <button
                  className="btn quiet"
                  type="button"
                  onClick={() => document.getElementById("home-schedule")?.scrollIntoView({ block: "start" })}
                >
                  <CalendarDays size={17} />
                  График
                </button>
              ) : (
                <Link className="btn quiet" to="/shifts/schedule">
                  <CalendarDays size={17} />
                  График
                </Link>
              )}
              <Link className="btn quiet" to="/team">
                <Users size={17} />
                Команда
              </Link>
              <Link to="/waiting" className="btn primary">
                Все задачи{waiting?.unknown ? " · ?" : waiting ? " · " + waiting.value : ""}
                <ArrowRight size={16} />
              </Link>
            </>
          ) : (
            <>
              <button
                className="btn quiet"
                type="button"
                onClick={() => document.getElementById("today-handover")?.scrollIntoView({ block: "center" })}
              >
                <MessageSquareText size={17} />
                Передача смены{handover > 0 && <i className="dot peach" />}
              </button>
              <Link
                className="btn primary"
                to={current && who ? shiftPath(who, current.startedAt) : "/shifts/mine"}
                state={{ back }}
              >
                <ChartNoAxesCombined size={17} />
                {current && who ? "Разбор смены" : "Мои смены"}
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
