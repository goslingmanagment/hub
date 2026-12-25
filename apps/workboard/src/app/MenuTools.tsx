import { CircleHelp } from "lucide-react";
import { useState } from "react";
import { Modal } from "@agency_hub_core/ui";
import { PreviewButton } from "./Preview.js";
import { ThemeSwitch } from "./ThemeSwitch.js";

/** Workboard's tools at the menu's foot: the help, and what the bar over the screen has no room for. */
export function MenuTools({ canPreview }: { canPreview: boolean }) {
  const [help, setHelp] = useState(false);
  return (
    <div className="wb-tools">
      {canPreview && <PreviewButton />}
      <button className="wb-help" onClick={() => setHelp(true)} title="Помощь">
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
