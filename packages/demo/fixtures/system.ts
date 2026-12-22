import { daysAgo, demoError, hoursAgo, iso, type DemoHandlers, type DemoRequest } from "../core.ts";
import { demoConfigView } from "./system-config.ts";
import {
  demoAdminIncidents,
  demoAdminLogs,
  demoClientHealth,
  demoConnectivityReport,
  demoConnectivityReports,
  demoDbStats,
  demoDiagTicketIssue,
  demoDiagTicketRevoke,
  demoDiagTickets,
  demoQueueJobs,
  demoSyncRunDetail,
} from "./system-dev.ts";
import {
  demoBannedWords,
  demoStoredReads,
  demoWebhookCatalog,
  demoWebhookDeliveries,
  demoWebhookPolicy,
} from "./system-ofapi.ts";
import { demoPageSyncBlocks, demoSyncHistoryRequests, demoSyncOverview, demoSyncPages } from "./system-sync.ts";
import { reportHandlers } from "./system-reports.ts";
import { demoSystemState } from "./system-state.ts";
import { peopleMessagesHandlers } from "./system-people-messages.ts";

type Capability =
  | "read:messages" | "read:money" | "read:observations_envelope" | "read:datasets" | "request:hydration"
  | "write:publication_drafts" | "approve:publications" | "write:fan_queues" | "read:content" | "read:team"
  | "withdraw:publications" | "delete:posts" | "look:media" | "write:reports" | "signin:taskindex" | "signin:contentops" | "introspect:agent_keys";

/** The agents of the keys (fixtures/people.ts): whose each key is. */
const AGENTS = {
  helper: { code: "helper-bot", displayName: "Помощник в чате", state: "working" },
  contentops: { code: "contentops", displayName: "Сервер ContentOps", state: "working" },
  queues: { code: "queue-bot", displayName: "Сборщик очередей", state: "working" },
} as const;

/**
 * The agents' read keys: the research agent, ContentOps (its own content only) in the middle of a replacement — the
 * new key issued two hours ago with the same pages and rights, the old one working out its day — the queue builder,
 * a service's own key (no agent), and two that ended before the people registry (no agent either).
 */
function agentKeys(request: DemoRequest) {
  const now = request.now;
  const key = (
    id: number,
    name: string,
    prefix: string,
    capabilities: Capability[],
    pageLabels: string[],
    createdDaysAgo: number,
    expiresInDays: number,
    lastUsedHoursAgo: number | null,
    revokedDaysAgo: number | null = null,
    agent: (typeof AGENTS)[keyof typeof AGENTS] | null = null,
    lastOperation: string | null = null,
    /** A replacement was issued for it so long ago: it ends a day after that, whatever `expiresInDays` says. */
    replacedHoursAgo: number | null = null,
  ) => {
    const expiresAt = replacedHoursAgo === null ? daysAgo(now, -expiresInDays) : hoursAgo(now, replacedHoursAgo - 24);
    const revokedAt = revokedDaysAgo === null ? null : iso(daysAgo(now, revokedDaysAgo));
    return {
      id,
      name,
      keyPrefix: `agency_hub_agent_${prefix}`,
      capabilities,
      pageLabels,
      expiresAt: iso(expiresAt),
      createdAt: iso(daysAgo(now, createdDaysAgo)),
      revokedAt,
      lastUsedAt: lastUsedHoursAgo === null ? null : iso(hoursAgo(now, lastUsedHoursAgo)),
      isActive: revokedAt === null && expiresAt.getTime() > now.getTime(),
      replacedAt: replacedHoursAgo === null ? null : iso(hoursAgo(now, replacedHoursAgo)),
      agent: agent === null ? null : { ...agent },
      lastCall: lastOperation === null || lastUsedHoursAgo === null ? null : { at: iso(hoursAgo(now, lastUsedHoursAgo)), operation: lastOperation },
    };
  };
  const all = ["mia-1", "mia-2", "mia-3", "mia-of", "mia-vip-of", "nova-1", "ivy-1", "ivy-2"];
  const contentops: { capabilities: Capability[]; pages: string[] } = {
    capabilities: ["read:content", "write:publication_drafts", "approve:publications", "withdraw:publications", "look:media", "signin:contentops"],
    pages: ["mia-1", "mia-2", "mia-3", "nova-1"],
  };
  return [
    key(7, "Исследователь архива", "Xk4q9TzP2w", ["read:messages", "read:money", "read:datasets", "read:observations_envelope", "request:hydration", "read:team"], all, 41, 79, 0.3, null, AGENTS.helper, "agentShiftReview"),
    // A replacement in its day: the two keys of one agent are equal, the old one ends by itself.
    key(14, "ContentOps, декабрь", "Vd6yL2pHc4", contentops.capabilities, contentops.pages, 0.08, 90, 0.4, null, AGENTS.contentops, "agentDatasetQuery"),
    key(9, "ContentOps", "m3RfV8bN1c", contentops.capabilities, contentops.pages, 8, 82, 2.6, null, AGENTS.contentops, "agentDatasetQuery", 2),
    key(10, "Очереди фанов", "Q7pLs2dYe9", ["read:datasets", "read:money", "write:fan_queues"], ["mia-1", "mia-2", "nova-1"], 5, 85, 19, null, AGENTS.queues, "agentFanQueueCreate"),
    key(13, "TaskIndex: вход и «кто этот ключ»", "Hn2wQ5sLr8", ["signin:taskindex", "introspect:agent_keys"], ["mia-1"], 1, 89, 0.1, null, null, "agentKeyIntrospect"),
    // The agents that publish report pages (system-reports.ts): the traffic routine and the boards.
    key(11, "Трафик", "Tf3kW8mZr2", ["write:reports"], ["mia-1"], 4, 86, 2.6),
    key(12, "Доски агентства", "Bd9xQ1nVs6", ["write:reports"], ["mia-1"], 3, 87, 0.7),
    key(4, "Разбор страниц Ivy (разовый)", "aZ5h0KcW3u", ["read:messages", "read:datasets"], ["ivy-1", "ivy-2"], 62, -2, 300),
    key(3, "Старый агент отчётов", "Tr8vN6eJq1", ["read:money", "read:datasets"], ["mia-1", "nova-1"], 120, 245, 2_100, 33),
  ].sort((left, right) => Number(right.isActive) - Number(left.isActive) || right.id - left.id);
}

/** Demo answers of this area's screens (see demo/core.ts). */
export const systemHandlers: DemoHandlers = {
  // Система → Отчёты агентов, Трафик → Сводка: the pages agents publish.
  ...reportHandlers,
  // System → «Fansly» / «OnlyFans»
  syncOverview: (request) => demoSyncOverview(request),
  pageSyncBlocks: (request) => demoPageSyncBlocks(request),
  syncPages: (request) => demoSyncPages(request),
  syncHistoryRequests: (request) => demoSyncHistoryRequests(request),

  // System → «OnlyFans API»
  adminOfapiWebhookCollectionPolicy: () => demoWebhookPolicy(),
  adminOfapiWebhookEventCatalog: () => demoWebhookCatalog(),
  adminOfapiWebhookDeliveries: (request) => demoWebhookDeliveries(request),
  ofapiBannedWordsAdminGet: () => demoBannedWords(),
  ofapiReadCollectionsGet: (request) => demoStoredReads(request),

  // System → «Конфигурация», «Функции», «Ключи агентов»
  adminConfig: (request) => demoConfigView(request),
  agentKeyList: (request) => agentKeys(request),
  // «Выпустить на замену»: the answer Hub gives (the new key with the old one's agent, pages and rights; the old one
  // a day from its end), so the one showing of the token can be seen. Nothing is kept: the list stays as it was.
  agentKeyReplace: (request) => {
    const body = (request.body ?? {}) as { name?: unknown };
    const old = agentKeys(request).find((key) => key.id === Number(request.params.id));
    if (!old) return demoError(404, "not_found", "Agent key not found");
    if (!old.isActive || old.agent === null || typeof body.name !== "string" || body.name.trim() === "") {
      return demoError(409, "conflict", "The key cannot be replaced");
    }
    return {
      token: "agency_hub_agent_demo0000000000000000000000000000",
      key: {
        ...old, id: 99, name: body.name.trim(), keyPrefix: "agency_hub_agent_demo000000", createdAt: iso(request.now),
        expiresAt: iso(daysAgo(request.now, -90)), lastUsedAt: null, lastCall: null, replacedAt: null,
      },
      replaced: { ...old, replacedAt: iso(request.now), expiresAt: iso(hoursAgo(request.now, -24)) },
    };
  },

  // System → developer screens
  adminLogs: (request) => demoAdminLogs(request),
  adminIncidents: (request) => demoAdminIncidents(request),
  adminSyncRunDetail: (request) => demoSyncRunDetail(request),
  adminQueueJobs: (request) => demoQueueJobs(request),
  adminDbStats: (request) => demoDbStats(request),
  adminClientHealth: (request) => demoClientHealth(request),
  adminConnectivityReports: (request) => demoConnectivityReports(request),
  adminConnectivityReport: (request) => demoConnectivityReport(request),
  adminDiagTickets: (request) => demoDiagTickets(request),
  adminDiagTicketIssue: (request) => demoDiagTicketIssue(request),
  adminDiagTicketRevoke: (request) => demoDiagTicketRevoke(request),

  // System → «Состояние»: the routines and copies (the `hub-demo-scenario` cookie: healthy, mac-silent).
  systemState: (request) => demoSystemState(request),
  // Система → «Сообщения людям»: the server's sender as merged (no token, every kind off) and what it held.
  ...peopleMessagesHandlers,
};
