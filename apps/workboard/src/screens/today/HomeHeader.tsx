import { ArrowRight, ChartNoAxesCombined, Users } from "lucide-react";
import { CalendarDays } from "@agency_hub_core/ui/icons";
import { useSearchParams } from "react-router";
import { formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { useEffect } from "react";
import { Button, LinkButton, StatusDot } from "@agency_hub_core/ui";
import { useOwnName } from "@/shared/identity";
import { shiftPath, useBackState } from "@/shared/links";
import { navWaiting, useWorkboardNav } from "@/shared/nav";
import { reviewAhead } from "@/shared/reviewRead";
import { useMe } from "@/shared/useMe";
import { previewId } from "@/app/document";
import { rowsOf, todayShiftsOf } from "@/shared/shifts/ownShifts";
import { useToday, useTodayShifts, WEEK_DAYS } from "./data";
import "./header.css";

export default function HomeHeader({ team: leadsTeam, both }: { team: boolean; both: boolean }) {
  const { user } = useMe();
  const [params] = useSearchParams();
  const other = new URLSearchParams(params);
  other.set("home", leadsTeam ? "mine" : "team");
  const waiting = navWaiting(useWorkboardNav());
  const name = useOwnName();
  const { back } = useBackState("Сегодня");
  const home = useToday();
  // Their own shift is named only in the header of their own numbers.
  const journal = useTodayShifts(WEEK_DAYS, !leadsTeam);
  const teams = home.data?.team?.teams;
  const live = new Set(teams?.flatMap((one) => one.onShift.map((shift) => shift.userId))).size;
  const current = journal.data && todayShiftsOf(rowsOf(journal.data.rows)).row?.shift;
  const who = current?.userId ?? user?.id;
  const date = formatWeekdayDay(new Date());
  const status = teams && `${live} ${ruPlural(live, "чаттер", "чаттера", "чаттеров")} на смене`;
  useEffect(() => {
    document.title = (previewId !== null && name ? name + " · Только просмотр — " : "") + "Сегодня — Workboard";
  }, [name]);
  return (
    <header className="wb-studio wb-today-intro">
      <div>
        <h1 className="wb-header__title">{leadsTeam ? "Команда сегодня" : name ? `Привет, ${name}!` : "Сегодня"}</h1>
        {leadsTeam && (
          <div className="wb-today-status">
            <StatusDot tone={live ? "success" : "info"} />
            {home.data && <span>{formatTimeOfDay(home.data.serverNow)} МСК</span>}
            <span>{status || date}</span>
          </div>
        )}
      </div>
      <div className="wb-today-actions">
        {both && <LinkButton to={{ search: "?" + other }}>{leadsTeam ? "Мои показатели" : "Вся команда"}</LinkButton>}
        {leadsTeam ? (
          <>
            {teams?.length ? (
              <Button icon={CalendarDays} onClick={() => document.getElementById("home-schedule")?.scrollIntoView({ block: "start" })}>График</Button>
            ) : (
              <LinkButton icon={CalendarDays} to="/shifts/schedule">График</LinkButton>
            )}
            <LinkButton icon={Users} to="/team">Команда</LinkButton>
            <LinkButton variant="primary" to="/waiting">
              Все задачи{waiting?.unknown ? " · ?" : waiting ? " · " + waiting.value : ""}
              <ArrowRight size={16} />
            </LinkButton>
          </>
        ) : (
          <LinkButton icon={ChartNoAxesCombined} to={current && who ? shiftPath(who, current.startedAt) : "/shifts/mine"} state={{ back }}
            {...(current && who ? reviewAhead(who, current.startedAt, current.ongoing) : undefined)}>
            {current && who ? "Разбор смены" : "Мои смены"}
          </LinkButton>
        )}
      </div>
    </header>
  );
}
