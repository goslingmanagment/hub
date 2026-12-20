import { ArrowRight, CalendarDays, ChartNoAxesCombined, MessageSquareText, Users } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { formatDuration, formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { useOwnName, useWaitingCount } from "@/shared/identity";
import { shiftPath, useBackState } from "@/shared/links";
import { useMe } from "@/shared/useMe";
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
    : current && `${current.ongoing ? "На смене" : "Последняя смена, " + formatWeekdayDay(current.startedAt)} · ${formatDuration(current.workedMinutes)}`;
  return (
    <ScreenHeader
      title={leadsTeam ? "Команда сегодня" : name ? `Привет, ${name}!` : "Сегодня"}
      documentTitle="Сегодня"
      meta={<span className="wb-home-status" data-live={!!(leadsTeam ? live : current?.ongoing)}>{leadsTeam && home.data && formatTimeOfDay(home.data.serverNow) + " МСК · "}{status || date}</span>}
      actions={
        <span className="wb-home-actions">
          {both && <Link to={{ search: "?" + other }}>{leadsTeam ? "Мои показатели" : "Вся команда"}</Link>}
          {leadsTeam && teams?.length ? (
            <button type="button" onClick={() => document.getElementById("home-schedule")?.scrollIntoView({ block: "start" })}>
              <CalendarDays size={16} />График
            </button>
          ) : <Link to="/shifts/schedule"><CalendarDays size={16} />График</Link>}
          {leadsTeam ? (
            <>
              <Link to="/team"><Users size={16} />Команда</Link>
              <Link to="/waiting" className="wb-home-primary">
                Все задачи{waiting?.unknown ? " · ?" : waiting ? " · " + waiting.value : ""}<ArrowRight size={16} />
              </Link>
            </>
          ) : (
            <>
              <button type="button" onClick={() => document.getElementById("today-handover")?.scrollIntoView({ block: "center" })}>
                <MessageSquareText size={16} />Передача смены{handover > 0 && " · " + handover}
              </button>
              <Link className="wb-home-primary" to={current && who ? shiftPath(who, current.startedAt) : "/shifts/mine"} state={{ back }}>
                <ChartNoAxesCombined size={16} />{current && who ? "Разбор смены" : "Мои смены"}
              </Link>
            </>
          )}
        </span>
      }
    />
  );
}
