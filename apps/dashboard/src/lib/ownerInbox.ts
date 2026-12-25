import {
  waitingGroupOf, waitingProductOf, waitingSinceOf,
  type Matter, type NotificationsIncidentItem, type WaitingGroupId, type WaitingProductId,
} from "@agency_hub_core/contracts";
import { addDays, isMoscowDay, moscowDayOf } from "@agency_hub_core/look/moscow";

/** A view of open matters, never a new state of the underlying records. */
export const INBOX_SECTIONS = ["risk", "decision", "review", "notice", "team"] as const;
export type InboxSection = (typeof INBOX_SECTIONS)[number];
export const INBOX_VIEWS = ["important", "review", "notice", "team", "all"] as const;
export type InboxView = (typeof INBOX_VIEWS)[number];
export const SECTION_NAMES: Record<InboxSection, string> = {
  risk: "Риски и блокировки", decision: "Нужно решение", review: "На контроле", notice: "Уведомления", team: "У команды",
};

const DECISIONS = new Set([
  "sale.dispute", "sale.pot_offer", "sale.claim", "ledger.sale_question", "ledger.paid_day_changed",
  "question.asked", "off_platform.pending", "shift.report.gone_counted", "shift.report.after_paid",
  "shift.report.confirm", "people.proposal_open", "people.no_pay_terms", "people.no_working_page", "person.no_pages",
  "history.request", "ledger.off_platform",
]);
const BLOCKERS = new Set([
  "page.login_needed", "people.left_with_access", "people.login_unlinked", "people.page_without_access",
  "custom.paid_conflict", "send.held", "page_change.held", "page_change.unknown", "page_change.rejected", "copy.stale",
  "contentops.custom_in_plan", "ledger.sheet_column",
]);
// The owner has to act on these even if the original signal has not repeated.
const OWNER_INCIDENTS = new Set([
  "ofapi_platform_notice", "publishing_stopped", "publication_not_published", "ofapi_chargebacks_reconcile_failed",
  "auth_blocked", "wrong_transactions_writer", "db_disk_usage",
]);
const NOTIFICATIONS = new Set([
  "extension.critical", "reporter.silent", "registration.of_order", "registration.of_stale",
  "agent.reminder", "question.answered",
]);

export function scheduledAt(matter: Matter): number | undefined {
  const value = matter.evidence.publishAt;
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

export function inboxSection(matter: Matter, now: number): InboxSection {
  const { kind, evidence } = matter;
  if (!matter.mine) return "team";
  if (waitingGroupOf(kind) === "info") return "notice";
  if (kind === "incident.open") {
    return evidence.incidentKey === "chatspace_tab:global:signed_out" || OWNER_INCIDENTS.has(String(evidence.incidentKind)) ? "risk" : "review";
  }
  if (kind === "ledger.check") return evidence.severity === "urgent" ? "risk" : "review";
  if (kind === "chargeback.review") return evidence.needsDecision === true ? "decision" : "review";
  if (kind === "publication.draft") {
    const at = scheduledAt(matter);
    return at !== undefined && at <= now ? "notice" : "decision";
  }
  if (kind === "content.week_approve") {
    const monday = typeof evidence.monday === "string" ? evidence.monday : null;
    return isMoscowDay(monday) && addDays(monday, 7) <= moscowDayOf(now) ? "notice" : "decision";
  }
  if (BLOCKERS.has(kind)) return "risk";
  if (DECISIONS.has(kind)) return "decision";
  if (kind.startsWith("routine.") || NOTIFICATIONS.has(kind)) return "notice";
  // A new kind stays visible for review until we know whose decision it needs.
  return "review";
}

interface ScheduleCheck {
  checked: string;
  page: string;
  days: { date: string; empty: boolean }[];
}

/** Only combine a plan and a check for the same page and days. The report can include yesterday
 * or run past Sunday. A missing or malformed report makes no assertion about the schedule. */
function scheduleCheck(matter: Matter, today: string): ScheduleCheck | null {
  const { date, holes } = matter.evidence;
  const page = matter.pageLabels[0];
  if (!page || matter.pageLabels.length !== 1 || typeof date !== "string" || !isMoscowDay(date) || !Array.isArray(holes)) return null;
  const days = holes.flatMap((row: unknown) => {
    if (!row || typeof row !== "object" || !("date" in row) || !("queued" in row) || !("expected" in row)) return [];
    if (typeof row.date !== "string" || !isMoscowDay(row.date) || row.date < today) return [];
    if (typeof row.queued !== "number" || typeof row.expected !== "number" || row.queued < 0 || row.queued >= row.expected) return [];
    return [{ date: row.date, empty: row.queued === 0 }];
  }).sort((a, b) => a.date.localeCompare(b.date));
  return days.length ? { checked: date, page, days } : null;
}

export interface InboxItem {
  key: string;
  section: InboxSection;
  product: WaitingProductId;
  group: WaitingGroupId;
  since: string | null;
  count: number;
  /** The orders waiting for delivery only have a count, never an invented start date. */
  matter: Matter | null;
  incident?: NotificationsIncidentItem;
  schedule?: ScheduleCheck;
}

export function inboxItems(matters: readonly Matter[], customOrders: number, now: number): InboxItem[] {
  const items = matters.filter((matter) => matter.state === "open").map((matter): InboxItem => ({
    key: String(matter.id), section: inboxSection(matter, now),
    product: waitingProductOf(matter.kind), group: waitingGroupOf(matter.kind),
    since: waitingSinceOf(matter, now), count: 1, matter,
  }));
  const today = moscowDayOf(now);
  const checks = items.flatMap((item) => {
    if (!item.matter?.mine || item.matter.kind !== "content.schedule_gap") return [];
    const check = scheduleCheck(item.matter, today);
    if (!check) return [];
    item.schedule = check;
    return [check];
  });
  for (const item of items) {
    if (item.section !== "decision" || item.matter?.kind !== "content.week_approve") continue;
    const { monday } = item.matter.evidence;
    if (typeof monday !== "string" || !isMoscowDay(monday)) continue;
    const check = checks.find((one) => item.matter!.pageLabels.includes(one.page));
    if (!check) continue;
    const end = addDays(monday, 7);
    const days = check.days.filter(({ date }) => date >= monday && date < end);
    if (days.length) item.schedule = { ...check, days };
  }
  if (customOrders > 0) items.push({
    key: "orders", section: "review", product: "workboard", group: "customs", since: null, count: customOrders, matter: null,
  });
  return items;
}

/** The mirror touches a matter every minute. Only the incident knows when the problem last occurred.
 * A missing or truncated response must never move a signal out of review. */
export function withIncidentActivity(items: readonly InboxItem[], incidents: readonly NotificationsIncidentItem[], now: number): InboxItem[] {
  const byId = new Map(incidents.filter((one) => one.status === "open").map((one) => [one.id, one]));
  return items.map((item) => {
    if (item.matter?.kind !== "incident.open") return item;
    const id = item.matter.evidence.incidentId;
    const incident = typeof id === "number" ? byId.get(id) : undefined;
    if (!incident) return item;
    const quiet = now - Date.parse(incident.lastSeenAt) >= 24 * 60 * 60_000;
    return { ...item, incident, section: quiet && item.section === "review" ? "notice" : item.section };
  });
}

export function inView(section: InboxSection, view: InboxView) {
  return view === "all" || (view === "important" ? section === "risk" || section === "decision" : section === view);
}

export function inboxCount(items: readonly InboxItem[]) {
  return items.reduce((sum, item) => sum + item.count, 0);
}

/** Same issue, separate records. Only the heading is shared, never an action. */
const TOPICS: Record<string, string> = {
  "chargeback.review": "Возвраты и чарджбэки",
  "ledger.sale_question": "Вопросы по продажам",
  "sale.dispute": "Споры о продажах",
  "sale.pot_offer": "Продажи в общак",
  "ledger.paid_day_changed": "Изменения после выплаты",
  "shift.report.gone_counted": "Отчёты отменённых смен",
  "ledger.report_post": "Проверка отчётов",
  "off_platform.pending": "Продажи мимо площадки",
  "people.proposal_open": "Изменения по сотрудникам",
  "people.login_unlinked": "Входы без сотрудника",
  "people.page_without_access": "Доступ к страницам",
  "people.left_with_access": "Доступ после ухода",
  "content.week_approve": "Контент-план на неделю",
  "content.schedule_gap": "Пробелы в расписании",
  "contentops.custom_copy": "Копии кастомов вне папки",
  "contentops.custom_in_plan": "Кастомы в плане публикаций",
  "custom.paid_conflict": "Кастомы с отозванной оплатой",
  "traffic.link_unbound": "Ссылки без источника",
  "publication.draft": "Посты на утверждение",
  "publication.unknown": "Неизвестно, вышли ли посты",
  "page.login_needed": "Вход на страницы",
  "send.held": "Зависшие отправки",
  "routine.silent": "Нет отчёта о запуске",
  "routine.failed": "Неудачные запуски",
  "agent.reminder": "Напоминания",
  "custom.finding": "Возможные заказы",
  "question.asked": "Вопросы команды",
};

const CHECKS: Record<string, string> = {
  card_anchors: "Сверить остатки по картам", bybit_cash: "Сверить кассу Bybit с журналом",
  deposits: "Сверить зачисления с заявками", sources: "Проверить выгрузку операций", hub_pots: "Проверить выплаты из общака",
};

const INCIDENTS: Record<string, string> = {
  ai_provider_billing: "Оплата сервисов ИИ", ai_provider_failed: "Сбои сервисов ИИ",
  fansly_sync_engine: "Сбои сбора Fansly", read_gateway_capture: "Сбои сбора данных",
};

export function topicOf({ matter, section }: InboxItem): string {
  if (!matter) return "Кастомы к выдаче";
  const { kind, evidence } = matter;
  if (kind === "publication.draft" && section === "notice") return "Черновики с прошедшей датой";
  if (kind === "chargeback.review" && section === "decision") return "Решения по вычетам";
  if (kind === "incident.open" && typeof evidence.incidentKind === "string") {
    const key = String(evidence.incidentKey);
    if (key.endsWith(":anthropic:balance_low")) return "Низкий баланс Anthropic";
    if (key.endsWith(":openrouter:balance_low")) return "Низкий баланс OpenRouter";
    if (evidence.platform === "onlyfans" && key.endsWith(":collection_stale")) return "Задержка сбора данных OnlyFans";
    return INCIDENTS[evidence.incidentKind] ?? matter.title;
  }
  if (kind === "ledger.check" && typeof evidence.name === "string") {
    const known = typeof evidence.check === "string" ? CHECKS[evidence.check] : undefined;
    return known ?? evidence.name.charAt(0).toUpperCase() + evidence.name.slice(1);
  }
  return TOPICS[kind] ?? matter.title;
}

export function topicsOf(items: readonly InboxItem[]) {
  const groups = new Map<string, InboxItem[]>();
  for (const item of items) {
    // Teams can own different items with the same title. Keep products and types separate.
    const key = [item.section, item.product, item.matter?.kind, topicOf(item)].join("/");
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  // Missed commitments first. Within technical reports, sort by the latest signal.
  function priority(item: InboxItem) {
    if (item.section === "decision" && item.matter?.kind === "publication.draft") return -1;
    if (item.section !== "review") return 0;
    switch (item.matter?.kind) {
      case "custom.overdue_owner": case "custom.overdue": case "content.schedule_gap":
      case "custom.not_at_model_owner": case "custom.shot_not_given": return 0;
      case "incident.open": return 1;
      case "ledger.check": case "chargeback.review": return 2;
      default: return 3;
    }
  }
  function time(item: InboxItem) {
    if (item.section === "decision" && item.matter?.kind === "publication.draft") return scheduledAt(item.matter) ?? Infinity;
    if (item.incident) return -Date.parse(item.incident.lastSeenAt);
    if (!item.since) return Infinity;
    return item.section === "notice" ? -Date.parse(item.since) : Date.parse(item.since);
  }
  const compare = (a: InboxItem, b: InboxItem) => priority(a) - priority(b) || time(a) - time(b) || a.key.localeCompare(b.key);
  return Array.from(groups, ([key, rows]) => {
    rows.sort(compare);
    return { key, title: topicOf(rows[0]!), rows, count: inboxCount(rows) };
  }).sort((a, b) => compare(a.rows[0]!, b.rows[0]!));
}
