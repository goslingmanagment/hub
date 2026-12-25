import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { RefreshCw } from "lucide-react";
import { formatChecked, formatTimeOfDay, formatUpdated } from "@agency_hub_core/look/format";
import { useScreenFrame } from "./screenFrame.js";

export interface PageFreshness {
  at: string | number | Date;
  onRefresh?: (() => void) | undefined;
  refreshing?: boolean | undefined;
  /** For archives and published reports this is the time of the check. */
  frozen?: boolean | undefined;
}

/** «Обновлено в 23:41, 5 мин назад»: quiet, and it is the refresh button. */
export function PageFresh({ at, onRefresh, refreshing = false, frozen = false }: PageFreshness) {
  const text = refreshing ? "Обновляем…" : frozen ? formatChecked(at) : formatUpdated(at);
  if (!onRefresh) return <span>{text}</span>;
  return (
    <button type="button" className="page-fresh" disabled={refreshing} onClick={onRefresh} title={`Обновить · ${text}`} aria-label={text}>
      <span className="fresh-full">{text}</span>
      <span className="fresh-clock" aria-hidden>{refreshing ? "…" : formatTimeOfDay(at)}</span>
      <RefreshCw size={14} aria-hidden="true" className={refreshing ? "animate-spin" : ""} />
    </button>
  );
}

function PageWindowLine({ window, fresh }: { window?: ReactNode; fresh?: PageFreshness | undefined }) {
  return (
    <>
      {window && <span className="hub-window">{window}</span>}
      {fresh && <PageFresh {...fresh} />}
    </>
  );
}

/**
 * What a screen says about itself, handed to the header its frame draws: the
 * main button, the dates of the window and when it was updated, and on a deep
 * screen the object's name. A screen never draws a period or a page chip: the
 * frame does.
 */
export function PageHeader({
  title,
  description,
  actions,
  window,
  fresh,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** The dates shown: «28 окт. – 3 нояб., сравнение с 21–27 окт.». */
  window?: ReactNode;
  fresh?: PageFreshness | undefined;
}) {
  const { slots, mode } = useScreenFrame();
  const deep = mode === "deep";
  const deepTitle = deep && typeof title === "string" ? title : null;

  useEffect(() => {
    if (deepTitle) document.title = `${deepTitle} — Hub`;
  }, [deepTitle]);

  return (
    <>
      {deep && title && slots.title && createPortal(title, slots.title)}
      {deep && description && slots.subtitle && createPortal(description, slots.subtitle)}
      {actions && slots.actions && createPortal(actions, slots.actions)}
      {(window || fresh) && slots.window && createPortal(<PageWindowLine window={window} fresh={fresh} />, slots.window)}
    </>
  );
}
