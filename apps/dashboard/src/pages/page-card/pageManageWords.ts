import type { PageChangeSetWire, PageChangeWire } from "@agency_hub_core/contracts";
import { KernelApiError } from "@/api/sdk";
import { UNKNOWN_OUTCOME, isUnknownOutcome } from "@agency_hub_core/ui/console/settingsFeedback";

/** «Управление страницей»: the screen's words for what Hub's page management says in codes. */

type Kind = PageChangeWire["kind"];

export const KIND_LABEL: Readonly<Record<Kind, string>> = {
  display_name: "Имя",
  bio: "Описание",
  tags: "Теги",
  automated_message: "Автосообщение",
  tier: "Тир",
  tier_order: "Порядок тиров",
  wall: "Стена",
  wall_order: "Порядок стен",
  pins: "Закреплённые посты",
};

export const KIND_ORDER: readonly Kind[] = ["display_name", "bio", "tags", "automated_message", "tier", "tier_order", "wall", "wall_order", "pins"];

/** The automated message's trigger as the site's form names it. */
export function triggerLabel(trigger: number | null): string {
  if (trigger === null) return "—";
  if (trigger === 0) return "Выключено";
  if (trigger === 3) return "Новый фолловер";
  if (trigger === 15) return "Новый подписчик";
  return `Триггер ${trigger}`;
}

/** Seconds as a person reads them: 30 с, 2 мин, 24 ч. */
export function secondsLabel(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds === 0) return "0 с";
  if (seconds < 60 || seconds % 60 !== 0) return `${seconds} с`;
  if (seconds < 3600 || seconds % 3600 !== 0) return `${seconds / 60} мин`;
  if (seconds < 172_800 || seconds % 86_400 !== 0) return `${seconds / 3600} ч`;
  return `${seconds / 86_400} д`;
}

export const FIELD_LABEL: Readonly<Record<string, string>> = {
  displayName: "Имя",
  about: "Описание",
  tags: "Теги",
  triggerType: "Когда",
  tierId: "Тир",
  delaySeconds: "Задержка",
  cooldownSeconds: "Не чаще раза в",
  content: "Текст",
  name: "Название",
  color: "Цвет",
  benefits: "Преимущества",
  order: "Порядок",
  hidden: "Видимость",
  pins: "Закреплено",
};

/** Who prepared a set. */
export function actorLabel(actor: PageChangeSetWire["preparedBy"]): string {
  return actor.kind === "owner" ? actor.name : `агент ${actor.name}`;
}

export const SOURCE_LABEL: Readonly<Record<PageChangeSetWire["source"], string>> = {
  owner_ui: "из консоли",
  agent_key: "агентом",
  person_door: "из ContentOps",
  rollback: "откат",
};

/** The last digits of a post's id: enough to tell the posts of one wall apart. */
export const shortPost = (postId: string) => `…${postId.slice(-6)}`;

/** One step (one write) in a few words. */
export function stepLabel(route: string, intent: unknown): string {
  const at = (key: string) => {
    const value = typeof intent === "object" && intent !== null ? (intent as Record<string, unknown>)[key] : undefined;
    return typeof value === "string" ? value : null;
  };
  switch (route) {
    case "manage.display_name": return "Записать имя";
    case "manage.profile_bio": return "Записать описание";
    case "manage.tag_add": return `Добавить тег ${at("tag") ?? ""}`.trim();
    case "manage.tag_delete": return `Убрать тег ${at("tag") ?? ""}`.trim();
    case "manage.automated_create": return "Создать автосообщение";
    case "manage.automated_edit": return "Записать автосообщение";
    case "manage.tier_edit": return "Записать тир";
    case "manage.tier_order": return "Записать порядок тиров";
    case "manage.wall_save": return at("wallId") === null ? `Создать стену ${at("name") ?? ""}`.trim() : "Записать стену";
    case "manage.wall_order": return "Записать порядок стен";
    case "manage.pin_add": return `Закрепить пост ${shortPost(at("postId") ?? "")}`;
    case "manage.pin_remove": return `Открепить пост ${shortPost(at("postId") ?? "")}`;
    case "manage.pin_move": return "Передвинуть закреп";
    default: return route;
  }
}

/** Hub's refusals by their reason, in the screen's words. */
const REASON_WORDS: Readonly<Record<string, string>> = {
  page_manage_off: "Управление страницей выключено.",
  page_manage_stopped: "Управление страницей остановлено: сначала снимите стоп.",
  forbidden_word: "В тексте стоп-слово модели.",
  nothing_to_change: "На странице уже так: менять нечего.",
  entity_busy: "Это уже меняется в другом открытом наборе.",
  set_changed: "Набор изменился, пока вы смотрели. Обновите экран и проверьте ещё раз.",
  not_draft: "Набор уже не черновик.",
  not_discardable: "Набор уже пишется: остановить его можно, только выключив управление страницей.",
  not_resolvable: "Это изменение уже разобрано.",
  not_undoable: "Откатывать нечего.",
  idempotency_key_reused: "Этот запрос уже был с другим содержимым. Обновите экран.",
  idempotency_race: "Такой же набор готовится прямо сейчас. Обновите экран.",
  no_sync_page: "У страницы нет браузера, который пишет на Fansly.",
  not_fansly: "Управление есть только у страниц Fansly.",
  too_many_changes: "Слишком много изменений в одном наборе.",
  too_many_steps: "Слишком много записей для одного изменения: разбейте его.",
  duplicate_entity: "Два изменения набора меняют одно и то же.",
  duplicate_tag: "Тег назван дважды.",
  duplicate_post: "Пост назван дважды.",
  unknown_rule: "Такого автосообщения на странице нет.",
  unknown_tier: "Такого тира на странице нет.",
  unknown_wall: "Такой стены на странице нет.",
  rule_has_attachments: "У автосообщения есть вложения: такое Hub пока не меняет.",
  rule_trigger_not_managed: "Такой триггер автосообщения Hub не меняет.",
  tier_on_wrong_trigger: "Тир выбирают только для нового подписчика.",
  tier_has_promotions: "У тира есть промо: такой тир Hub не меняет.",
  tier_has_no_active_plan: "У тира нет активного плана.",
  main_or_default_wall: "Главную стену Hub не меняет.",
  wall_name_taken: "Стена с таким названием уже есть.",
  too_many_walls: "На странице уже 30 стен.",
  main_wall_not_first: "Главная стена остаётся первой.",
  not_every_tier: "Порядок должен назвать каждый тир один раз.",
  not_every_wall: "Порядок должен назвать каждую стену один раз.",
  profile_has_socials_or_badges: "В профиле есть соцсети или бейджи: такое описание Hub пока не пишет.",
  display_name_cannot_be_cleared: "Имя нельзя откатить к пустому.",
  created_rule_unknown: "Неизвестно, какое автосообщение создалось: откат невозможен.",
  created_wall_unknown: "Неизвестно, какая стена создалась: откат невозможен.",
  before_unknown: "Неизвестно, как было до изменения: откат невозможен.",
};

/** A write's refusal: the screen's words and Hub's own message under them. No answer: the outcome is unknown. */
export function writeError(error: unknown): { text: string; detail?: string } {
  if (isUnknownOutcome(error)) return { text: `${UNKNOWN_OUTCOME} Обновите экран и проверьте.` };
  const message = error instanceof Error ? error.message : "";
  const body = error instanceof KernelApiError ? error.body : null;
  const reason = typeof body === "object" && body !== null && typeof (body as { reason?: unknown }).reason === "string" ? (body as { reason: string }).reason : null;
  const words = reason === null ? undefined : REASON_WORDS[reason];
  if (words) return message ? { text: words, detail: message } : { text: words };
  return { text: message || "Hub отказал." };
}

/**
 * Why a change is where it is, when the screen has words for it: an owner's resolve and its reason, «already so».
 * A step's own failure (`step_…`) is said by the step's line; the rest is Hub's code, shown as it is.
 */
export function changeReasonLabel(reason: string | null): string | null {
  if (reason === null || reason.startsWith("step_")) return null;
  if (reason.startsWith("resolved:")) return `Разобрано: ${reason.slice("resolved:".length)}`;
  if (reason === "already_matched") return "На странице уже было так.";
  return reason;
}
