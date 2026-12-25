import { ChevronRight, LockKeyhole } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useMatches } from "react-router";
import { carryParams } from "@/shared/links";
import { RowsNote } from "@/shared/rows/RowsNote";
import { useFresh } from "@/shared/rows/useBuilt";
import type { ScreenHandle } from "./screenHandle.js";
import { formatTimeOfDay } from "@agency_hub_core/look/format";
import { MOSCOW_TIME_ZONE } from "@agency_hub_core/look/moscow";
import { matchScreen, screenById, screenEntryPath, type Role } from "@agency_hub_core/ui/screens";
import { PRODUCT_BASE } from "./document.js";
import { PreviewButton } from "./Preview.js";
import { ThemeSwitch } from "./ThemeSwitch.js";

const dayFormat = new Intl.DateTimeFormat("ru-RU", {
  weekday: "long",
  day: "numeric",
  month: "long",
  timeZone: MOSCOW_TIME_ZONE,
});

/** Only these two labels depend on the clock. Align to the Moscow minute and stop in hidden tabs. */
function BoardClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: number | undefined;
    const update = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const at = Date.now();
      setNow(at);
      timer = window.setTimeout(update, 60_000 - at % 60_000);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  const day = dayFormat.format(now);
  // «Нет связи, данные на 14:05» stands in place of the clock: two times side by side would be read as one.
  const { asOf } = useFresh();
  return (
    <>
      <span className="wb-boardbar-day">{day.charAt(0).toUpperCase() + day.slice(1)}</span>
      {asOf === null && (
        <span className="wb-boardbar-hub" title="Время Workboard по Москве">
          <LockKeyhole size={13} aria-hidden />
          Hub · {formatTimeOfDay(now)} МСК
        </span>
      )}
      <RowsNote />
    </>
  );
}

export function BoardBar({ canPreview, role, sectionId }: { canPreview: boolean; role: Role; sectionId: string | null }) {
  const location = useLocation();
  const screen = useMemo(() => matchScreen(PRODUCT_BASE + location.pathname)?.screen, [location.pathname]);
  const handle = useMatches().at(-1)?.handle as ScreenHandle | undefined;
  const section = sectionId && screenById(sectionId);
  const parent = handle?.detailTitle && section && section.product === "workboard" ? section : null;
  const home = screen?.id === "today";
  return (
    <div className="wb-boardbar">
      <div>
        {home ? (
          <strong>Сегодня</strong>
        ) : (
          <>
            <Link to="/today">Сегодня</Link>
            <ChevronRight size={14} aria-hidden />
            {parent && (
              <>
                <Link to={{ pathname: screenEntryPath(parent, role).slice(PRODUCT_BASE.length), search: carryParams(location.search).toString() }}>
                  {parent.label}
                </Link>
                <ChevronRight size={14} aria-hidden />
              </>
            )}
            <strong>{handle?.detailTitle ?? screen?.title ?? (section ? section.title : "Workboard")}</strong>
          </>
        )}
        <BoardClock />
        {canPreview && <PreviewButton />}
        <ThemeSwitch />
      </div>
    </div>
  );
}
