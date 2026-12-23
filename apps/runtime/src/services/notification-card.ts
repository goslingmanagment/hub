import type { NotificationIncidentRow, TelegramIncidentCard } from "@agency_hub_core/db";
import { ruPlural } from "@agency_hub_core/look";

import { aiProviderAccountOfIncidentSubKey, incidentTitleForKind, parseIncidentSubKey, WORKBOARD_ROWS_SUBKEY } from "./notification-incidents.ts";
import { burnAmounts } from "./notification-live.ts";
import { durationRu } from "./notification-ru.ts";

type Incident = Pick<NotificationIncidentRow, "id" | "kind" | "incidentKey" | "errorCode" | "errorSummary" | "stream">;
type Member = TelegramIncidentCard["members"][string];

export interface OwnerAlert {
  key: string;
  member: Member;
  closedTitle?: string;
}

/** Group only known shared work. A separate login, platform notice or money incident has its own action. */
export function ownerAlert(incident: Incident, page: string | null, origin: string, heldMs?: number): OwnerAlert {
  const sub = parseIncidentSubKey(incident);
  const summary = incident.errorSummary ?? "";
  const label = page ? page + " · " : "";
  const hub = origin + "/system/failures";
  const alert = (title: string, detail: string, action: string, key = incident.incidentKey, priority = 2): OwnerAlert =>
    ({ key, member: { title: label + title, detail, action, priority } });
  if (incident.kind === "fansly_sync_engine") {
    if (sub === "browser:exit_ip_unknown" || sub === "browser:proxy") {
      const elapsed = heldMs === undefined ? "" : " уже " + durationRu(heldMs);
      return {
        ...alert("Запросы Hub приостановлены",
          sub === "browser:proxy" ? "Браузер не может подключиться к Fansly через прокси" + elapsed + "."
            : "Браузер не может подтвердить выходной IP" + elapsed + ". Повторные проверки пока не помогли.",
          "Проверьте доступность прокси у поставщика."),
        closedTitle: label + (sub === "browser:proxy" ? "Сбой подключения к прокси закрыт" : "Сбой проверки IP закрыт"),
      };
    }
    if (sub === "browser:exit_ip_changed") return alert("Изменился выходной IP",
      "Браузер остановил работу страницы.", "Проверьте адрес у поставщика перед возобновлением работы.");
    if (sub === "browser:login_required" && page) return alert("Нужен вход в Fansly",
      "Синхронизация страницы остановлена.", "Войдите заново\n" + origin + "/settings/pages/" + encodeURIComponent(page) + "/login");
    if (sub === "stuck" && summary.includes("publish.background")) return alert("Зависли задачи публикации",
      "Фоновый сбор данных о публикациях не продвигается.", "Проверьте очередь публикаций в Hub.", "fansly:publish.background");
    if (sub === "live_degraded" && summary.includes("manage.background") && summary.includes("quarantined")) {
      return alert("Приостановлены фоновые задачи Fansly",
        "Hub перестал повторять задачи управления страницей.", "Проверьте причину остановки в Hub.\n" + hub, "fansly:manage.background");
    }
  }
  if (incident.kind === "ofapi_burn_rate") {
    const amounts = burnAmounts(summary);
    return alert("Ускорился расход кредитов OnlyFans API",
      amounts ? `За час списано ${amounts.spent} ${ruPlural(amounts.spent, "кредит", "кредита", "кредитов")} при пороге ${amounts.threshold}. Когда дневной бюджет закончится, синхронизация остановится.`
        : "Расход за час превысил порог.",
      "Проверьте списания и источники расхода.\n" + origin + "/money/costs/onlyfans-api",
      incident.incidentKey, amounts && amounts.spent >= 2 * amounts.threshold ? 3 : 2);
  }
  if (incident.kind === "ofapi_auth") {
    const expired = incident.errorCode === "session_expired";
    return alert("OnlyFans API потерял доступ", "Синхронизация страницы остановлена.",
      (expired ? "Проверьте восстановление сессии." : "Войдите в OnlyFans API заново.") + "\n" + origin + "/system/onlyfans-api",
      incident.incidentKey, expired ? 1 : 2);
  }
  if (incident.kind === "chatspace_tab" && (sub === "signed_out" || sub === "silent")) {
    return alert(sub === "silent" ? "Нет связи с ChatSpace" : "ChatSpace потерял вход",
      "Новые продажи и возвраты OnlyFans могут приходить с задержкой.",
      (sub === "silent" ? "Проверьте серверную вкладку." : "Войдите в OnlyMonster заново.") + "\n" + origin + "/api/v1/chatspace-browser/screen");
  }
  if (incident.kind === "ai_provider_billing") {
    const account = aiProviderAccountOfIncidentSubKey(sub);
    const provider = sub === "google" || summary.startsWith("Google Cloud")
      ? "Google Cloud"
      : sub === "aistar" || sub?.startsWith("aistar:") || summary.startsWith("AI STAR")
        ? "AI STAR"
        : sub?.startsWith("openrouter") || summary.startsWith("OpenRouter")
          ? "OpenRouter"
          : "Anthropic";
    const billing = "billing:" + provider;
    if (account?.invalid || incident.errorCode === "provider_auth") return alert(provider + " отклонил ключ",
      account ? "Недоступен аккаунт " + account.label + "." : "Запросы ИИ отклоняются.", "Проверьте доступ и ключ в кабинете провайдера.");
    if (account) return alert("Anthropic · исчерпан баланс аккаунта " + account.label, "Hub переключается на следующий аккаунт.",
      "Проверьте запас средств у провайдера.", billing, 1);
    if (sub === "anthropic:balance_low" || sub === "openrouter:balance_low") {
      const deadline = /runs? out about (\d{2}\.\d{2} \d{2}:\d{2}) MSK/.exec(summary)?.[1];
      return alert(provider + " · заканчиваются средства",
        deadline ? "По прогнозу, средств хватит до " + deadline + " по Москве." : "Генерация остановится, когда баланс закончится.",
        "Проверьте запас средств у провайдера.", billing, 1);
    }
    if (sub === "anthropic" || sub === "openrouter" || sub === "aistar" || sub === "google" || sub === null) return alert(provider + " отклоняет запросы ИИ",
      "Провайдер сообщил о проблеме с оплатой.", "Проверьте баланс и ограничения аккаунта.", billing);
  }
  if (incident.kind === "ai_provider_failed" && sub === "media_describe_account_stop") {
    return alert("Описание изображений остановлено", "Провайдер отклонил запрос. Автоматического перезапуска не будет.",
      "Проверьте доступ к провайдеру и возобновите обработку в Hub.");
  }
  if (incident.kind === "ai_provider_failed" && (sub === "aistar" || sub === "google")) {
    const provider = sub === "google" ? "Google Cloud" : "AI STAR";
    return alert(provider + " не отвечает", "Ни одна модель из цепочки не ответила. Генерации ИИ у чаттеров падают.",
      "Проверьте статус " + provider + " и настройки моделей в Hub.\n" + origin + "/settings/ai",
      "ai_provider_failed:global:" + sub);
  }
  if (incident.kind === "publication_not_published") {
    const id = /^Publication (\d+) /.exec(summary)?.[1];
    return alert("Публикация" + (id ? " №" + id : "") + " не вышла",
      "При проверке площадки Hub не нашёл публикацию.", "Проверьте публикацию на площадке перед повторной отправкой.");
  }
  if (incident.kind === "ofapi_platform_notice") {
    return alert("Новое письмо от OnlyFans", "Задержка с ответом может привести к заморозке выплат.",
      "Откройте уведомления страницы и прочитайте письмо OnlyFans.");
  }
  const title = incidentTitleForKind({ kind: incident.kind, subKey: sub }, "ru");
  if (incident.kind === "capture_payload_parity" && sub?.startsWith(WORKBOARD_ROWS_SUBKEY)) {
    // One mistake of a rule reaches several kinds of rows at once.
    return alert(title, "Hub пересчитывает найденные строки и сверяет остальные.", "Если сообщение не закроется за сутки, проверьте сбой в Hub.\n" + hub, "workboard:rows", 1);
  }
  return alert(title, incident.stream ? "Поток " + incident.stream : "", "Проверьте сбой в Hub.\n" + hub);
}

export type CardChange = {
  text: string;
  editMessageId?: number;
  card: Omit<TelegramIncidentCard, "messageId">;
};

/** Apply one transition to the last successfully delivered snapshot. A recovery cannot create a message. */
export function planCardChange(input: {
  target: string;
  previous: { card: TelegramIncidentCard; at: Date } | null;
  alert: OwnerAlert;
  incidentId: number;
  closing: boolean;
  manual?: boolean;
  now: Date;
}): CardChange | null {
  const { alert, target, closing, incidentId, now } = input;
  const previous = input.previous?.card.target === target && input.previous.card.key === alert.key ? input.previous : null;
  const members = { ...previous?.card.members };
  const existing = members[incidentId];
  const active = Object.keys(members).length > 0;
  if (closing && !existing) return null;
  if (closing) delete members[incidentId];
  else members[incidentId] = alert.member;

  // AI success and failure can alternate within seconds. Keep the high-water mark through that churn.
  const ai = alert.key.startsWith("billing:") || alert.key.startsWith("ai_provider_");
  const recent = previous && now.getTime() - previous.at.getTime() < 30 * 60_000;
  const reuse = previous && (active || (ai && recent));
  const peak = reuse ? previous.card.peak : 0;
  const edit = Boolean(reuse && (closing || alert.member.priority <= peak));
  const entries = Object.values(members).sort((a, b) => b.priority - a.priority);
  const primary = entries[0];
  const other = entries.slice(1, 11).map((member) => "• " + member.title);
  if (entries.length > 11) other.push("И ещё " + (entries.length - 11) + " в Hub");
  const text = primary
    ? [[primary.priority > 1 ? "🔴 " + primary.title : "⚠️ " + primary.title, ...other, primary.detail]
      .filter(Boolean).join("\n"), primary.action].join("\n\n")
    : !input.manual && alert.closedTitle ? "✅ " + alert.closedTitle
      : (input.manual ? "✅ Закрыто вручную" : "✅ Сбой закрыт") + "\n«" + existing!.title + "»";
  return {
    text,
    ...(edit && previous ? { editMessageId: previous.card.messageId } : {}),
    card: { target, key: alert.key, edited: edit, members, peak: Math.max(peak, closing ? 0 : alert.member.priority) },
  };
}
