import {
  ArrowUpRight,
  ChevronRight,
  CircleHelp,
  LockKeyhole,
  Moon,
  PanelsTopLeft,
  PanelLeftClose,
  PanelLeftOpen,
  Sparkles,
  Sun,
} from "lucide-react";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useMatches } from "react-router";
import { carryParams } from "@/shared/links";
import type { ScreenHandle } from "./routes.js";
import { Modal } from "@agency_hub_core/ui";
import { formatTimeOfDay } from "@agency_hub_core/ui/format";
import { MOSCOW_TIME_ZONE } from "@agency_hub_core/ui/moscow";
import { matchScreen, menuItemAt, screenById, screenEntryPath, type Role } from "@agency_hub_core/ui/screens";
import { useThemeStore } from "@agency_hub_core/ui/theme";
import { studio, PRODUCT_BASE, switchHref } from "./edition.js";
import { PreviewButton } from "./Preview.js";

type SwitchProps = { hasSources: boolean; canPreview?: boolean };

const darkQuery = "(prefers-color-scheme: dark)";
function subscribeToScheme(changed: () => void) {
  const scheme = window.matchMedia(darkQuery);
  scheme.addEventListener("change", changed);
  return () => scheme.removeEventListener("change", changed);
}

function ThemeSwitch({ label = false }: { label?: boolean }) {
  const { theme, setTheme } = useThemeStore();
  const systemDark = useSyncExternalStore(subscribeToScheme, () => window.matchMedia(darkQuery).matches);
  const dark = theme === "dark" || (theme === "system" && systemDark);
  const title = dark ? "Светлая тема" : "Тёмная тема";
  const Icon = dark ? Sun : Moon;
  return (
    <button type="button" className="wb-mode" onClick={() => setTheme(dark ? "light" : "dark")} title={title} aria-label={title}>
      <Icon size={18} aria-hidden />
      {label && <span>{title}</span>}
    </button>
  );
}

const dayFormat = new Intl.DateTimeFormat("ru-RU", {
  weekday: "long",
  day: "numeric",
  month: "long",
  timeZone: MOSCOW_TIME_ZONE,
});

export function BoardBar({ hasSources, canPreview, role }: SwitchProps & { role: Role }) {
  const location = useLocation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);
  const path = PRODUCT_BASE + location.pathname;
  const screen = matchScreen(path)?.screen;
  const handle = useMatches().at(-1)?.handle as ScreenHandle | undefined;
  const sectionId = menuItemAt(path);
  const section = sectionId && screenById(sectionId);
  const parent = handle?.detailTitle && section && section.product === "workboard" ? section : null;
  const home = screen?.id === "today";
  const day = dayFormat.format(now);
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
        <span className="wb-boardbar-day">{day.charAt(0).toUpperCase() + day.slice(1)}</span>
        <span className="wb-boardbar-hub" title="Время Workboard по Москве">
          <LockKeyhole size={13} aria-hidden />
          Hub · {formatTimeOfDay(now)} МСК
        </span>
        {canPreview && <PreviewButton />}
        <div className="wb-versions">
          <a
            href={switchHref(location, hasSources)}
            target="_blank"
            rel="noopener noreferrer"
            title="Открыть классическую версию в новой вкладке"
          >
            Классика <ArrowUpRight size={13} aria-hidden />
          </a>
          <span aria-current="true">Новая</span>
        </div>
        <ThemeSwitch />
      </div>
    </div>
  );
}

const COMPACT_KEY = "workboard-beta-compact";

export function EditionSwitch({ hasSources, canPreview }: SwitchProps) {
  const location = useLocation();
  const [compact, setCompact] = useState(() => {
    try {
      return studio && localStorage.getItem(COMPACT_KEY) === "1";
    } catch {
      return false;
    }
  });
  // The frame takes the folded menu's width by this mark on the document (edition.css).
  useLayoutEffect(() => {
    if (compact) document.documentElement.dataset.wbRail = "compact";
    else delete document.documentElement.dataset.wbRail;
  }, [compact]);
  const [help, setHelp] = useState(false);
  const title = studio ? "Классическая версия" : "Новая версия";
  const Toggle = compact ? PanelLeftOpen : PanelLeftClose;
  const Version = studio ? PanelsTopLeft : Sparkles;
  function toggle() {
    setCompact(!compact);
    try {
      localStorage.setItem(COMPACT_KEY, compact ? "0" : "1");
    } catch {
      /* Per tab only. */
    }
  }
  return (
    <div className="wb-edition">
      {canPreview && <PreviewButton />}
      {studio && (
        <button
          type="button"
          className="wb-rail-toggle"
          onClick={toggle}
          title={compact ? "Развернуть меню" : "Свернуть меню"}
          aria-label={compact ? "Развернуть меню" : "Свернуть меню"}
          aria-expanded={!compact}
        >
          <Toggle size={17} aria-hidden />
        </button>
      )}
      <a
        href={switchHref(location, hasSources)}
        target="_blank"
        rel="noopener noreferrer"
        title={title + " в новой вкладке"}
        aria-label={title + " в новой вкладке"}
      >
        <Version size={17} aria-hidden />
        <span>{studio ? "Классика" : title}</span>
        <ArrowUpRight size={15} aria-hidden />
      </a>
      {studio && (
        <>
          <button className="wb-rail-help" onClick={() => setHelp(true)} title="Помощь">
            <CircleHelp size={18} aria-hidden />
            <span>Помощь</span>
          </button>
          <ThemeSwitch label />
          {help && (
            <Modal title="Как пользоваться Workboard" onClose={() => setHelp(false)}>
              <div className="wb-help-tips">
                <section>
                  <strong>Быстрый переход</strong>
                  <p>Нажмите ⌘ K или Ctrl K и начните вводить название раздела. В поиске также можно сменить тему.</p>
                </section>
                <section>
                  <strong>Что происходило в смене</strong>
                  <p>
                    Откройте смену из журнала. Выделите время на графике и перетащите выделение, чтобы увидеть диалоги за
                    другой отрезок. Края меняют длину интервала.
                  </p>
                </section>
                <section>
                  <strong>Две версии рядом</strong>
                  <p>
                    «Классика» откроет тот же раздел в соседней вкладке. В обеих версиях действуют те же права доступа.
                    Изменения видны сразу в обеих.
                  </p>
                </section>
              </div>
            </Modal>
          )}
        </>
      )}
    </div>
  );
}
