import { ArrowUpRight, PanelsTopLeft, PanelLeftClose, PanelLeftOpen, Sparkles } from "lucide-react";
import { useState } from "react";
import { useLocation } from "react-router";
import { beta, switchHref } from "./edition.js";

export function EditionSwitch({ hasSources }: { hasSources: boolean }) {
  const location = useLocation();
  const [compact, setCompact] = useState(false);
  const title = beta ? "Классическая версия" : "Попробовать бету";
  const Toggle = compact ? PanelLeftOpen : PanelLeftClose;
  const Version = beta ? PanelsTopLeft : Sparkles;
  return (
    <div className="wb-edition" data-compact={compact || undefined}>
      <a href={switchHref(location, hasSources)} target="_blank" rel="noopener noreferrer"
        title={title + " в новой вкладке"} aria-label={title + " в новой вкладке"}>
        <Version size={17} aria-hidden />
        <span>{title}</span>
        <ArrowUpRight size={15} aria-hidden />
      </a>
      {beta && (
        <button type="button" onClick={() => setCompact(!compact)}
          title={compact ? "Развернуть меню" : "Свернуть меню"}
          aria-label={compact ? "Развернуть меню" : "Свернуть меню"} aria-expanded={!compact}>
          <Toggle size={17} aria-hidden />
        </button>
      )}
    </div>
  );
}
