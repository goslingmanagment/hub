import { CircleHelp, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useLayoutEffect, useState } from "react";
import { Modal } from "@agency_hub_core/ui";
import { keepMenuFolded, markMenuFolded, menuFolded } from "./menuFold.js";
import { PreviewButton } from "./Preview.js";
import { ThemeSwitch } from "./ThemeSwitch.js";

/** The menu's own tools at its foot: folding it, the help, and what the bar over the screen has no room for. */
export function MenuTools({ canPreview }: { canPreview: boolean }) {
  const [compact, setCompact] = useState(menuFolded);
  useLayoutEffect(() => markMenuFolded(compact), [compact]);
  const [help, setHelp] = useState(false);
  const Toggle = compact ? PanelLeftOpen : PanelLeftClose;
  function toggle() {
    setCompact(!compact);
    keepMenuFolded(!compact);
  }
  return (
    <div className="wb-tools">
      {canPreview && <PreviewButton />}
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
          </div>
        </Modal>
      )}
    </div>
  );
}
