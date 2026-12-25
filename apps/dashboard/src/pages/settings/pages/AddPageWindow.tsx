import { useNavigate } from "react-router";
import { ChevronRight } from "lucide-react";
import { browserDraftRoute } from "@/lib/navigation";
import { Modal } from "@agency_hub_core/ui";
import { OFAPI_OFF_REASON, OFAPI_UNKNOWN_REASON, type OfapiStatus } from "@agency_hub_core/ui/statusWords";

/**
 * «Добавить страницу»: the platform first. Fansly is only a move to the connecting
 * screen; OnlyFans opens its form, and only while its API is on (ia.md §0, п. 11).
 */
export function AddPageWindow({ ofapi, onClose, onChooseOnlyFans }: {
  ofapi: OfapiStatus;
  onClose: () => void;
  onChooseOnlyFans: () => void;
}) {
  const navigate = useNavigate();
  const onlyFansBlocked = ofapi === "off" ? `${OFAPI_OFF_REASON}.` : ofapi === "unknown" ? `${OFAPI_UNKNOWN_REASON}.` : null;
  const options = [
    {
      title: "Fansly",
      text: "Вставьте прокси: Hub сам войдёт в аккаунт в отдельном браузере.",
      disabled: false,
      action: () => navigate(browserDraftRoute()),
    },
    {
      title: "OnlyFans",
      text: onlyFansBlocked ?? "Подключите аккаунт в OnlyFans API, затем укажите здесь его имя на OnlyFans.",
      disabled: onlyFansBlocked !== null,
      action: onChooseOnlyFans,
    },
  ];
  return (
    <Modal title="Добавить страницу" onClose={onClose}>
      <ul className="grid gap-2">
        {options.map((option) => (
          <li key={option.title}>
            <button type="button" className="option-row" disabled={option.disabled} onClick={option.action}>
              <span className="min-w-0 flex-1">
                <span className="block font-medium">{option.title}</span>
                <span className="mt-0.5 block text-14 text-ink-2">{option.text}</span>
              </span>
              {!option.disabled && <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-ink-3" />}
            </button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}
