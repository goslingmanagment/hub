import type { AgentHistoryRequest, AgentSyncPageStatus, SyncEngineStop } from "@agency_hub_core/contracts";

import { formatDateTime, formatTimeOfDay } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";

// The words of the Fansly screen (System → «Сбор данных → Fansly»): the Fansly Sync Engine's page status
// (`/api/v1/sync/pages`) and its history requests
// (`/api/v1/sync/history-requests`) as the owner reads them. No engine rule
// lives here: every count, bound and estimate is the server's; the tab names
// them, adds the three classes up and turns instants into ages and spans.

export type EnginePageStatus = AgentSyncPageStatus;
export type EngineWorkClass = keyof EnginePageStatus["queue"];
export type EngineHistoryRequest = AgentHistoryRequest;
/** One thing that stops keys of a page from sending now (the server's
 *  `engineStops`: the owner's pauses and the engine's hold evaluator). */
export type EngineStop = SyncEngineStop;
export type EngineStopped = "none" | "some" | "all";

/** The engine status of a page as the tab holds it: the status of a page the
 *  engine reads, still loading, failed, or `idle` — the engine has no row for
 *  the page, or holds it in a mode in which it sends nothing (`mode`). */
export type EngineStatusState =
  | { kind: "ready"; status: EnginePageStatus }
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "idle"; mode: EnginePageStatus["mode"] | null };

/** The modes in which the engine is the page's sender. */
const ENGINE_READING_MODES: ReadonlySet<EnginePageStatus["mode"]> = new Set(["handover", "live"]);

export function engineStatusState(status: EnginePageStatus | undefined): EngineStatusState {
  if (status === undefined) return { kind: "idle", mode: null };
  return ENGINE_READING_MODES.has(status.mode) ? { kind: "ready", status } : { kind: "idle", mode: status.mode };
}

/** The classes in the order the scheduler serves them. */
export const ENGINE_WORK_CLASSES: readonly EngineWorkClass[] = ["urgent", "requests", "planned"];

export const ENGINE_CLASS_LABELS: Record<EngineWorkClass, string> = {
  urgent: "Срочное",
  requests: "Заявки",
  planned: "Плановое",
};

/** "Почему ждёт" (plan §10), the engine's closed dictionary — the one place a
 *  reason gets its words, for every surface that shows one. A route (an
 *  endpoint of Fansly) puts work off in two ways: `route_budget` is its own
 *  pace, `route_hold` a 429's hold of it — the one place the page's status
 *  shows such a hold. */
const WAIT_LABELS: Record<string, string> = {
  not_due: "ждёт срока",
  pacer: "пауза между запросами",
  class_share: "ждёт очереди",
  page_hold: "страница ждёт",
  route_budget: "темп Fansly",
  route_hold: "Fansly просит подождать",
  resource_hold: "повтор после ошибок",
  subject_breaker: "повтор после ошибок",
  blocked_by_vendor: "Fansly отказывает",
  quarantined: "отложено на разбор",
  paused: "на паузе",
  dependency: "ждёт другую работу",
  ownership_unconfirmed: "нет сервера сбора",
  running: "читает",
};

/** The reasons of work that is ready to run — the server counts those rows
 *  in `runnable` (`isRunnableReason`, `engine/status.ts`): it waits only for
 *  its turn — the page's pause, its endpoint's own pace, or other work. */
const RUNNABLE_REASONS: ReadonlySet<string> = new Set(["pacer", "route_budget", "class_share"]);

/** What holds a page. A 429 never does: it holds its route (`route_hold`).
 *  `unreadable`: rows of the page's hold set the running build cannot read —
 *  the engine admits nothing while they stand. */
const PAGE_HOLD_WORDS: Record<string, string> = {
  auth: "Fansly не принимает вход",
  identity_mismatch: "Вход от другого аккаунта",
  network: "Нет сети",
  unreadable: "Записи ожидания не читаются этой версией Hub",
};

/** The page holds only new credentials end. */
const CREDENTIALS_HOLDS: ReadonlySet<string> = new Set(["auth", "identity_mismatch"]);

const REQUESTER_LABELS: Record<EngineHistoryRequest["requesterKind"], string> = {
  agent_key: "агент",
  owner_session: "владелец",
  owner_cli: "владелец, из консоли",
  legacy_hydration_wrapper: "старый маршрут заявок",
  switch_migration: "перенос при переключении",
};

/** The budget that sets a request's rate (step 3b ruling 11). */
const LIMITED_BY_LABELS: Record<EngineHistoryRequest["eta"]["limitedBy"], string> = {
  page: "пауза страницы",
  route: "лимит чтения сообщений",
  family: "общий лимит запросов к сообщениям",
};

/** The words of a waiting reason; null for a code the dictionary does not hold. */
export function engineWaitWords(reason: string): string | null {
  return WAIT_LABELS[reason] ?? null;
}

export function engineWaitLabel(reason: string): string {
  return engineWaitWords(reason) ?? reason;
}

/** 1 234 567: the page's numbers are counts, grouped the Russian way. */
export function engineCount(value: number): string {
  return Math.round(value).toLocaleString("ru-RU");
}

/** "12 с", "4 мин", "3 ч", "5 сут" since an instant (null: never). */
export function engineAgeText(iso: string | null, now: number = Date.now()): string | null {
  if (iso === null) return null;
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 120) return `${seconds} с`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes} мин`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ч`;
  return `${Math.round(hours / 24)} сут`;
}

/** A span of the ETA: "40 с", "12 мин", "1 ч 5 мин", "2 сут 3 ч". Rounded
 *  down, so a lower bound stays a lower bound. */
export function engineDurationText(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} ч` : `${hours} ч ${minutes % 60} мин`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} сут` : `${days} сут ${hours % 24} ч`;
}

/** An instant as a clock time, with its date when it is not today's. */
export function engineClockText(iso: string, now: number = Date.now()): string {
  const at = new Date(iso);
  const moscowDay = (value: Date) => value.toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow" });
  return moscowDay(at) === moscowDay(new Date(now)) ? formatTimeOfDay(at) : formatDateTime(iso, { yearUnlessCurrent: true });
}

export function engineHoldText(status: EnginePageStatus, now: number = Date.now()): string | null {
  const hold = status.holds.page;
  if (hold === null) return null;
  if (hold.until === "infinity") return "до нового входа";
  const words = hold.kind === "network" ? "сеть" : PAGE_HOLD_WORDS[hold.kind] ?? hold.kind;
  return `${words}, до ${engineClockText(hold.until, now)}`;
}

/** Who runs the page: the sync host, «сервер сбора» on screen. Without a running
 *  one nothing of the page is read, whatever its mode says: the last heartbeat is
 *  given so its age is plain. */
export function engineOwnerText(status: EnginePageStatus, now: number): string {
  const age = engineAgeText(status.owner.heartbeatAt, now);
  if (!status.owner.running) {
    return age === null
      ? "нет: страницу никто не читает"
      : `нет: страницу никто не читает (последний ответ ${age} назад)`;
  }
  return age === null ? "работает" : `отвечал ${age} назад`;
}

/** «Новые сообщения приходят сразу»: the page's socket, whether it is up, since
 *  when, and how long intake had stopped before this connection (`gapSince` is
 *  the gap every connection opens with, not a break in the one that runs). */
export function engineSocketText(status: EnginePageStatus, now: number = Date.now()): string {
  const ws = status.ws;
  if (ws === null) return "нет данных";
  if (!ws.connected) {
    return ws.since === null ? "нет, отключено" : `нет, отключено · последнее подключение в ${engineClockText(ws.since, now)}`;
  }
  const parts: string[] = [];
  if (ws.since === null) parts.push("да");
  else {
    parts.push(`да, с ${engineClockText(ws.since, now)}`);
    const gapSeconds = ws.gapSince === null
      ? 0
      : (new Date(ws.since).getTime() - new Date(ws.gapSince).getTime()) / 1000;
    if (gapSeconds >= 1) parts.push(`перед этим перерыв ${engineDurationText(gapSeconds)}`);
  }
  if (ws.decodeDebt > 0) parts.push(`не разобрано кадров: ${engineCount(ws.decodeDebt)}`);
  return parts.join(" · ");
}

/** What a class waits for, without the reasons that mean "its turn has not
 *  come" (those rows are counted as ready to run). */
export function engineWaitingText(queue: EnginePageStatus["queue"][EngineWorkClass]): string {
  return Object.entries(queue.waitingByReason)
    .filter(([reason, count]) => (count ?? 0) > 0 && !RUNNABLE_REASONS.has(reason))
    .map(([reason, count]) => `${engineWaitLabel(reason)}: ${engineCount(count ?? 0)}`)
    .join(", ");
}

/** Requests the page sent over the last hour, all classes. */
export function engineSendsLastHour(status: EnginePageStatus): number {
  return ENGINE_WORK_CLASSES.reduce((sum, workClass) => sum + status.sendsLastHour[workClass], 0);
}

/** The hour's requests by resource, the busiest first. */
export function engineSendsByResource(status: EnginePageStatus): Array<{ resource: string; sends: number }> {
  return Object.entries(status.sendsLastHour.byResource)
    .filter(([, sends]) => sends > 0)
    .map(([resource, sends]) => ({ resource, sends }))
    .sort((a, b) => b.sends - a.sends || a.resource.localeCompare(b.resource));
}

// ── what stops work, and what is true of a stream ────────────────────────────

/** The stop is the page's refused credentials: only new ones end it. */
export function isCredentialsStop(stop: EngineStop): boolean {
  return stop.reason === "page_hold" && stop.by.some((kind) => CREDENTIALS_HOLDS.has(kind));
}

/**
 * A stop in words: what stops the keys and until when. `until` writes an instant
 * the way the surface writes its times; `keysOf`: how many keys there are, for a
 * pause that takes only some of them.
 */
export function engineStopText(
  stop: EngineStop,
  options: { until: (iso: string) => string; keysOf?: number | undefined },
): string {
  const end = stop.until === null ? "" : ` до ${options.until(stop.until)}`;
  switch (stop.reason) {
    case "paused":
      if (stop.by.includes("page")) return "На паузе: вся страница";
      if (stop.by.includes("requests")) return "На паузе: заявки на историю";
      // The codes of the keys are for «Подробнее».
      return options.keysOf !== undefined && stop.resources.length < options.keysOf
        ? `На паузе: ${engineCount(stop.resources.length)} из ${engineCount(options.keysOf)} ${ruPlural(options.keysOf, "задачи", "задач", "задач")}`
        : "На паузе";
    case "page_hold": {
      const kind = stop.by[0] ?? "";
      const words = PAGE_HOLD_WORDS[kind] ?? kind;
      if (isCredentialsStop(stop)) return `${words}: ждёт нового входа`;
      if (kind === "network") return `${words}, ждёт${end}`;
      return `${words}${end}`;
    }
    case "resource_hold":
      return `Повтор после ошибок${stop.until === null ? "" : ` в ${options.until(stop.until)}`}`;
    case "route_hold":
      return `Fansly просит подождать${end}`;
  }
}

/** The one thing that is true of a set of keys the engine reads — a stream, a
 *  block — now. "reading" is a claim, not a default. */
export type EngineReadingState =
  | "no_owner"
  | "switching"
  | "paused"
  | "page_held"
  | "held"
  | "attention"
  | "partly_paused"
  | "partly_held"
  | "reading"
  | "idle"
  | "never_read";

export interface EngineReadingFacts {
  mode: "handover" | "live";
  /** A sync host runs the page. */
  ownerRunning: boolean;
  /** How many of the keys can send nothing now, and what stops them. */
  stopped: EngineStopped;
  stops: readonly EngineStop[];
  /** The owner's pause stops every one of the keys, whatever else does. */
  paused: boolean;
  /** Some of their work is quarantined or refused by Fansly. */
  needsAttention: boolean;
  /** Their work that is open. */
  activeWork: number;
  /** Something of them was applied before. */
  everRead: boolean;
}

/**
 * What a badge says, first match: no host runs the page; every key is stopped
 * — by the owner's pause (the engine judges it first too), by the page's
 * hold, by a breaker or a 429's hold; work needs the owner; some keys are
 * stopped; work is open; nothing is.
 */
export function engineReadingState(facts: EngineReadingFacts): EngineReadingState {
  if (!facts.ownerRunning) return facts.mode === "handover" ? "switching" : "no_owner";
  if (facts.stopped === "all") {
    if (facts.paused) return "paused";
    return facts.stops.some((stop) => stop.reason === "page_hold") ? "page_held" : "held";
  }
  if (facts.needsAttention) return "attention";
  if (facts.stopped === "some") {
    return facts.stops.every((stop) => stop.reason === "paused") ? "partly_paused" : "partly_held";
  }
  if (facts.activeWork > 0) return "reading";
  return facts.everRead ? "idle" : "never_read";
}

export const READING_STATE_WORDS: Record<EngineReadingState, { text: string; detail: string }> = {
  no_owner: { text: "сервер сбора не ведёт страницу", detail: "Страницу не ведёт ни один сервер сбора: из неё ничего не читается." },
  switching: { text: "сервер сбора не ведёт страницу", detail: "Страница переключается на новый сбор: до конца переключения из неё ничего не читается." },
  paused: { text: "на паузе", detail: "Вы поставили на паузу всю страницу или все потоки блока." },
  page_held: { text: "страница ждёт", detail: "Сбор придержал страницу целиком: пока она ждёт, запросы не уходят." },
  held: { text: "ждёт", detail: "Сейчас ни один поток блока не может отправить запрос: что их держит, сказано ниже." },
  attention: { text: "нужно внимание", detail: "Часть работы отложена на разбор или Fansly в ней отказывает." },
  partly_paused: { text: "частично на паузе", detail: "Часть потоков на паузе, остальные читаются." },
  partly_held: { text: "частично ждёт", detail: "Часть потоков сейчас не может отправить запрос, остальные читаются." },
  reading: { text: "читается", detail: "Сервер сбора ведёт страницу, работа открыта, и её ничто не держит." },
  idle: { text: "нет открытой работы", detail: "Открытой работы сейчас нет; раньше читалось." },
  never_read: { text: "ничего не запрошено", detail: "Работа ещё не заводилась." },
};

/** How a state reads at a glance: `ok` — it is read; `quiet` — there is
 *  nothing to read, or the owner paused it; `warn` — it sends nothing, or less
 *  than it should, and nobody chose that. */
export type EngineReadingTone = "ok" | "quiet" | "warn";

export function engineReadingTone(state: EngineReadingState): EngineReadingTone {
  if (state === "reading") return "ok";
  // A part the owner paused himself does not make the page lag.
  return state === "paused" || state === "partly_paused" || state === "idle" || state === "never_read" ? "quiet" : "warn";
}

// ── history requests ────────────────────────────────────────────────────────

export function historyDepthText(depth: EngineHistoryRequest["depth"]): string {
  if (depth.kind === "all") return "вся история";
  if (depth.kind === "latest") return `последние ${engineCount(depth.count ?? 0)} сообщений`;
  return "до прежней границы";
}

export function historyRequesterText(kind: EngineHistoryRequest["requesterKind"]): string {
  return REQUESTER_LABELS[kind];
}

/** Fans whose reading is over, of all the request names: «26 из 40 фанов». */
export function historyFansText(request: EngineHistoryRequest): string {
  const { counts } = request;
  return `${engineCount(counts.ready)} из ${engineCount(counts.total)} ${ruPlural(counts.total, "фана", "фанов", "фанов")}`;
}

/** Where the other fans are: «читается 1 · в очереди 8 · Fansly отказывает 1». */
export function historyCountsText(request: EngineHistoryRequest): string {
  const { counts } = request;
  return [
    counts.loading > 0 ? `читается ${engineCount(counts.loading)}` : null,
    counts.queued > 0 ? `в очереди ${engineCount(counts.queued)}` : null,
    counts.blocked > 0 ? `Fansly отказывает ${engineCount(counts.blocked)}` : null,
    counts.refused > 0 ? `отклонено ${engineCount(counts.refused)}` : null,
    counts.cancelled > 0 ? `отменено ${engineCount(counts.cancelled)}` : null,
  ].filter((part): part is string => part !== null).join(" · ");
}

/** The share of the request's fans that are ready, for its bar. */
export function historyReadyPercent(request: EngineHistoryRequest): number {
  if (request.counts.total === 0) return 0;
  return Math.min(100, (request.counts.ready / request.counts.total) * 100);
}

/** Reads made and still needed: always "не меньше", and "по оценке" when the
 *  server has one (plan §4.3). */
export function historyReadsText(request: EngineHistoryRequest): string {
  const { reads } = request;
  const done = `сделано ${engineCount(reads.done)}`;
  if (request.state !== "open") return done;
  const estimate = reads.remainingEstimate === null ? "оценки нет" : `по оценке ${engineCount(reads.remainingEstimate)}`;
  return `${done} · осталось не меньше ${engineCount(reads.remainingMin)}, ${estimate}`;
}

/** The two numbers of the ETA and the rate they are counted at. */
export function historyEtaText(request: EngineHistoryRequest): string {
  const { eta } = request;
  const estimate = eta.estimateSeconds === null ? "оценки нет" : `по оценке ${engineDurationText(eta.estimateSeconds)}`;
  return `не меньше ${engineDurationText(eta.lowerBoundSeconds)}, ${estimate}`;
}

export function historyRateText(request: EngineHistoryRequest): string {
  const { eta } = request;
  return `${engineCount(eta.ratePerHour)} чтений в час · доля заявок ${eta.sharePercent} % · ограничивает ${LIMITED_BY_LABELS[eta.limitedBy]}`;
}

/** A hold in force: nothing is read until it ends, and its span is not in the
 *  ETA's seconds. Null: none. */
export function historyHoldText(request: EngineHistoryRequest, now: number = Date.now()): string | null {
  const hold = request.eta.hold;
  if (hold === null) return null;
  const scope = hold.scope === "page" ? "Страница ждёт" : "Чтение сообщений ждёт";
  const until = hold.until === null ? "без срока" : `до ${engineClockText(hold.until, now)}`;
  return `${scope} ${until}: чтения стоят, в оценку времени это не входит.`;
}

/** The `/message` route reads slower than its budget since a 429. */
export function historySlowdownText(request: EngineHistoryRequest): string | null {
  const slowdown = request.eta.slowdown;
  if (slowdown === null) return null;
  const perMinute = (rate: number) => rate.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
  return `Чтение замедлено после 429: ${perMinute(slowdown.effectivePerMin)} в минуту вместо ${perMinute(slowdown.currentPerMin)} (уже в оценке)`;
}

export function historyWaitingText(request: EngineHistoryRequest, now: number = Date.now()): string | null {
  if (request.waitingReason === null) return null;
  const until = request.waitingUntil === null ? "" : ` до ${engineClockText(request.waitingUntil, now)}`;
  return `${engineWaitLabel(request.waitingReason)}${until}`;
}

/** When the request stopped being open, in the owner's words. */
export function historyClosedText(request: EngineHistoryRequest): string | null {
  const when = (iso: string | null) => (iso === null ? "—" : formatDateTime(iso, { yearUnlessCurrent: true }));
  if (request.state === "done") return `выполнена ${when(request.doneAt)}`;
  if (request.state === "cancelled") return `отменена ${when(request.cancelledAt)}`;
  return null;
}

/** Open requests in the order the page serves them (its round robin; the
 *  server lists them newest first). */
export function openHistoryRequests(requests: readonly EngineHistoryRequest[]): EngineHistoryRequest[] {
  const position = (request: EngineHistoryRequest) => request.queuePosition ?? Number.MAX_SAFE_INTEGER;
  return requests.filter((request) => request.state === "open")
    .sort((a, b) => position(a) - position(b) || a.createdAt.localeCompare(b.createdAt));
}
