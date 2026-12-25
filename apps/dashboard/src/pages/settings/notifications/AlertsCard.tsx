import { useState } from "react";
import { Link } from "react-router";
import type { NotificationsSettingsResponse } from "@agency_hub_core/contracts";
import type { useUpdateNotificationsSettings } from "@/api/adminNotifications";
import { Card, Confirm } from "@agency_hub_core/ui";
import { toastError } from "@agency_hub_core/ui/settingsFeedback";
import { SwitchRow } from "./SwitchRow.js";

/**
 * What failures are sent. «Сбои, кроме ИИ» is honest about what it covers: the
 * old «Сбои сбора данных» switched off everything but the AI. Switching it off
 * asks first; the AI and voice switch acts at once, as it did.
 */
export function AlertsCard({ settings, writesUnavailable, update }: {
  settings: NotificationsSettingsResponse;
  writesUnavailable: boolean;
  update: ReturnType<typeof useUpdateNotificationsSettings>;
}) {
  const [confirmOff, setConfirmOff] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  function set(field: "syncFailureAlertsEnabled" | "aiCriticalAlertsEnabled", value: boolean, fromConfirm = false) {
    if (writesUnavailable) return;
    setConfirmError(null);
    update.mutate({ [field]: value }, {
      onSuccess: () => setConfirmOff(false),
      onError: () => {
        if (fromConfirm) setConfirmError("Настройка не сохранилась. Оповещения о сбоях остались включены.");
        else toastError("Настройка не сохранилась");
      },
    });
  }

  return (
    <Card
      className={settings.enabled ? undefined : "settings-muted"}
      title="Оповещения о сбоях"
      description="Сбои видны на экране «Сбои», даже если сообщения выключены."
      padding="none"
      footer={<Link to="/system/failures" className="ui-link">Посмотреть сбои</Link>}
    >
      <div className="settings-card-switches">
        <SwitchRow
          title="Сбои, кроме ИИ"
          hint="Сбор данных и вход в Fansly, публикации («Пост не вышел»), письма OnlyFans странице, база данных, вкладка ChatSpace. Сообщение при открытии и закрытии сбоя и сводка раз в сутки."
          checked={settings.syncFailureAlertsEnabled}
          disabled={writesUnavailable}
          onChange={(next) => {
            if (next) set("syncFailureAlertsEnabled", true);
            else { setConfirmError(null); setConfirmOff(true); }
          }}
        />
        <SwitchRow
          title="Сбои ИИ и голоса"
          hint="Оплата и отказы поставщика ИИ, голосовой сервис ElevenLabs. Сообщение при открытии и закрытии."
          checked={settings.aiCriticalAlertsEnabled}
          disabled={writesUnavailable}
          onChange={(next) => set("aiCriticalAlertsEnabled", next)}
        />
      </div>

      {confirmOff && (
        <Confirm
          title="Выключить оповещения о сбоях, кроме ИИ?"
          message="Перестанут приходить вход в Fansly, «Пост не вышел», письма OnlyFans странице и база данных. По правилам OnlyFans поздний ответ на письмо может заморозить доход страницы. Сбои останутся на экране «Сбои»."
          facts={[{ label: "Отменить", value: "Можно: включите обратно" }]}
          confirmLabel="Выключить"
          pendingLabel="Выключаем…"
          tone="primary"
          error={confirmError}
          isPending={update.isPending}
          onConfirm={() => set("syncFailureAlertsEnabled", false, true)}
          onClose={() => setConfirmOff(false)}
        />
      )}
    </Card>
  );
}
