import {
  CONTENTOPS_ORIGIN, CUSTOM_FINDING_KIND, HUB_WAITING_PATH, MATTER_INFO_KINDS, WAITING_GROUPS, WAITING_PRODUCTS, WORKBOARD_WAITING_PATH, waitingGroupLink, waitingSinceOf, waitingGroupOf, waitingToneOf, worstWaitingTone, type KernelOperationResponse, type Matter,
} from "@agency_hub_core/contracts";

import { formatDay, formatDayRange } from "@agency_hub_core/look/format";
import { addDays, mondayOf, moscowDayOf } from "@agency_hub_core/look/moscow";
import { isoWeekOf } from "@agency_hub_core/ui/waiting/kinds";

import { isDemoReply, type DemoHandlers, type DemoRequest } from "../core.ts";
import { DEMO_USERS } from "../world.ts";
import { notificationsIncidents } from "./costs-attention-queues.ts";
import { peopleHandlers } from "./people.ts";
import { demoAskMatters } from "./asks.ts";
import { demoPendingReversalEvents } from "./reversal-deductions.ts";
import { demoClaimMatters } from "./sale-claims.ts";
import { teamQuestionsHandlers } from "./team-questions.ts";
import { demoLinkUnboundSeeds } from "./traffic-link-fans.ts";
import { demoReportDays } from "./team-reports.ts";
import { DAY, HOUR, MIN, isoAt, viewerPages } from "./team-world.ts";
import { wbHeldHandlers } from "./wb-admin.ts";

/**
 * Дела of the invented agency (packages D and K): «Ждут вас» as one list. The
 * owner's matters are the old sections of «Решения» (the same questions and
 * held sends as their own fixtures, so a line shows their words), the
 * console's rows, and the new checks: people and access, the ledger's.
 * The cookie `hub-demo-scenario` picks how many: `matters-0`, `matters-6`,
 * `matters-40`, `matters-owner` (an ordinary day), or `matters-partial` (a source stopped responding).
 * Without it, every matter of the agency as it stands. Invented names and sums only.
 */

type ListAnswer = KernelOperationResponse<"mattersList">;
type WaitingAnswer = KernelOperationResponse<"mattersWaiting">;

const OWNER_ROLE = { kind: "role" as const, role: "owner" as const };
const LEAD_ROLE = { kind: "role" as const, role: "team_lead" as const };
const CHAT = "https://t.me/c/1000000000/57";

interface Seed {
  kind: string;
  key: string;
  title: string;
  pages?: string[];
  owner?: Matter["owner"];
  money?: boolean;
  evidence?: Record<string, unknown>;
  link?: string | null;
  object?: Matter["object"];
  /** How long ago it was opened. */
  agoMs: number;
}

/** A matter keeps its number while the others come and go, as a row of Hub's table does. */
const ids = new Map<string, number>();
function idOf(key: string): number {
  const known = ids.get(key) ?? 9000 + ids.size;
  ids.set(key, known);
  return known;
}

function matterOf(seed: Seed, id: number, now: number): Matter {
  const opened = isoAt(now - seed.agoMs);
  return {
    id,
    key: seed.key,
    kind: seed.kind,
    source: seed.kind.startsWith("ledger.") ? "ledger" : seed.kind.startsWith("contentops.") ? "contentops" : seed.kind === "agent.reminder" ? "agent" : "server",
    state: "open",
    closedHow: null,
    title: seed.title,
    object: seed.object ?? null,
    pageLabels: seed.pages ?? [],
    owner: seed.owner ?? OWNER_ROLE,
    watcherUserIds: [],
    mine: false,
    money: seed.money ?? false,
    evidence: seed.evidence ?? {},
    link: seed.link ?? null,
    openedAt: opened,
    lastSeenAt: isoAt(now - MIN),
    closedAt: null,
  };
}

/** The agency's matters as they stand: the old queues from their own fixtures, then the rest. */
function standing(request: DemoRequest): Seed[] {
  const now = request.now.getTime();
  const seeds: Seed[] = [];
  const ownerRequest: DemoRequest = { ...request, role: "owner", query: {} };
  const questions = teamQuestionsHandlers.teamLedgerQuestions?.(ownerRequest);
  if (questions && !isDemoReply(questions)) {
    for (const question of questions.owner) {
      seeds.push({
        kind: "ledger.sale_question", key: `ledger.sale_question:${question.id}`, title: `Вопрос «чья продажа» №${question.id}: ${question.pageLabel}`,
        pages: question.pageLabel ? [question.pageLabel] : [], money: question.netMills !== null,
        evidence: { questionId: question.id, askedAt: question.askedAt, occurredAt: question.occurredAt, netMills: question.netMills },
        link: "/workboard/waiting#questions", agoMs: now - Date.parse(question.askedAt),
      });
    }
  }
  // Заявки (package G): the owner's disputes, «мимо площадки», the week's nobody's sales; the chatter's claims to answer.
  seeds.push(...demoClaimMatters(request.now));
  // Вопросы тому, кто решает: the lead's to answer, the chatter's answer to read.
  for (const ask of demoAskMatters(now)) {
    seeds.push({ ...ask, owner: ask.owner === "team_lead" ? LEAD_ROLE : { kind: "user", userId: ask.owner, username: "", displayName: null } });
  }
  seeds.push({
    kind: "ledger.report_post", key: "ledger.report_post:8812", title: "Пост в «Отчётности» не разобран", pages: ["mia-1"], money: true,
    evidence: { postId: 8812, reportDate: isoAt(now - 3 * DAY).slice(0, 10), postedAt: isoAt(now - 2.2 * DAY), flags: ["unknown_author"], totalMills: 124_200, telegram: CHAT },
    link: "/workboard/waiting#reports", agoMs: 2.2 * DAY,
  });
  seeds.push({
    kind: "ledger.paid_day_changed", key: "ledger.paid_day_changed:77", title: "Выплаченный день изменён: kate.v", money: true,
    evidence: { changeId: 77, day: isoAt(now - 11 * DAY).slice(0, 10), model: "Mia", person: "kate-v", postedMills: 38_000, newMills: 43_000 },
    link: "/workboard/money/debts?person=kate-v", agoMs: 1.3 * DAY,
  });
  const held = wbHeldHandlers.clientSendCustodyList?.({ ...ownerRequest, query: { state: "held", limit: "100", offset: "0" } });
  if (held && !isDemoReply(held)) {
    for (const send of held.items) {
      seeds.push({
        kind: "send.held", key: `send.held:${send.attemptId}`, title: `Отправка без отчёта: ${send.pageLabel}`, pages: [send.pageLabel], owner: LEAD_ROLE,
        evidence: { attemptId: send.attemptId, purpose: send.purpose, partIndex: send.partIndex, partCount: send.partCount, sentBy: send.username, sentAt: send.createdAt },
        link: `/workboard/waiting?send=${send.attemptId}#held`, agoMs: now - Date.parse(send.createdAt),
      });
    }
  }
  seeds.push(
    { kind: "publication.draft", key: "publication.draft:5101", title: "Пост на утверждение: mia-1", pages: ["mia-1"], link: "/contentops/publications?page=mia-1&publication=5101&status=draft&window=all", agoMs: 5 * HOUR },
    { kind: "people.login_unlinked", key: "people.login_unlinked:12", title: "Вход без человека: tester.q", evidence: { userId: 12, username: "tester.q", namesake: { person: "tester-q", name: "Тестер", state: "left", leftOn: isoAt(now - 40 * DAY).slice(0, 10) } }, link: "/people/12/logins", agoMs: 6 * DAY },
    { kind: "people.page_without_access", key: "people.page_without_access:olya-m", title: "Работает без доступа: Оля, mia-of", pages: ["mia-of"], evidence: { person: "olya-m", pages: ["mia-of"], logins: ["olya.m"] }, link: "/people/olya-m/pages", agoMs: 20 * HOUR },
    {
      kind: "ledger.check", key: "ledger.check:card_cover", title: "Проверка ledger не проходит: карты покрывают списания", money: true,
      evidence: { check: "card_cover", name: "карты покрывают списания", severity: "warn", summary: "карта •0042: на счёте 5.40, к списанию 120.00 до 14.11, не хватает 114.60", failingSince: isoAt(now - 1.6 * DAY) },
      agoMs: 0.6 * DAY,
    },
    { kind: "page.login_needed", key: "page.login_needed:nova-1", title: "Нужен вход в Fansly: nova-1", pages: ["nova-1"], link: "/settings/pages/nova-1/login", agoMs: 3 * HOUR },
    { kind: "incident.open", key: "incident.open:901", title: "Сбой: Сбор сообщений mia-2 стоит 2 часа", pages: ["mia-2"], evidence: { openedAt: isoAt(now - 2 * HOUR) }, link: "/system/failures?page=all", agoMs: 2 * HOUR },
    // The always-on ChatSpace tab signed out of OnlyMonster (matters-mirror.ts): the line leads to its screen.
    {
      kind: "incident.open", key: "incident.open:902", title: "Серверная вкладка ChatSpace разлогинена в OnlyMonster",
      evidence: { incidentKind: "chatspace_tab", incidentKey: "chatspace_tab:global:signed_out", openedAt: isoAt(now - 5 * HOUR) },
      link: "/api/v1/chatspace-browser/screen", agoMs: 5 * HOUR,
    },
    // In-scope chargebacks/refunds waiting for an owner clawback decision (0456), synced live with demo queue.
    ...demoPendingReversalEvents().map((ev): Seed => ({
      kind: "chargeback.review",
      key: `chargeback.review:${ev.reversalId}`,
      title: `${ev.kind === "refund" ? "Возврат" : "Чарджбэк"} $${(ev.saleNetMills / 1000).toFixed(2)}: ${ev.pageLabel}`,
      pages: [ev.pageLabel],
      money: true,
      object: { type: "payment_reversal", id: String(ev.reversalId) },
      evidence: {
        eventId: ev.reversalId,
        kind: ev.kind,
        platform: ev.platform,
        state: "linked",
        grossMills: ev.saleGrossMills,
        netMills: ev.saleNetMills,
        reversedAt: ev.reversedAt,
        reversedAtBasis: "platform",
        since: ev.firstSeenAt,
        needsDecision: true,
      },
      link: "/workboard/waiting#chargebacks",
      agoMs: Math.max(HOUR, now - Date.parse(ev.firstSeenAt)),
    })),
    // Out-of-scope chargeback to review («Проверено» only, no clawback decision) and a custom whose payment was taken back (0454).
    {
      kind: "chargeback.review", key: "chargeback.review:3101", title: "Проверьте чарджбэк $64.99: mia-of", pages: ["mia-of"], money: true,
      object: { type: "payment_reversal", id: "3101" },
      evidence: {
        eventId: 3101, kind: "chargeback", platform: "onlyfans", state: "unlinked", grossMills: 64_990, netMills: 51_992,
        reversedAt: isoAt(now - 7 * HOUR), reversedAtBasis: "platform", since: isoAt(now - 7 * HOUR), needsDecision: false,
      },
      link: null, agoMs: 7 * HOUR,
    },
    // A counted report whose shift was cancelled afterwards: it counts until the owner keeps or cancels it (the board's demo shift).
    {
      kind: "shift.report.gone_counted", key: "shift.report.gone_counted:9120023", title: "Лев: смена 12.11 отменена, а её отчёт учтён ($182.40). Оставить или отменить?",
      pages: ["mia-2"], money: true, object: { type: "shift", id: "9120023" },
      evidence: { shiftId: 9_120_023, state: "dropped", version: 1, totalMills: 182_400, reportDate: "2026-11-12", overlapSales: 0 },
      link: "/workboard/report/9120023", agoMs: 3 * HOUR,
    },
    {
      kind: "custom.paid_conflict", key: "custom.paid_conflict:K-118", title: "Кастом K-118: оплату забрали (чарджбэк или возврат), решите, что с заказом: mia-vip-of",
      pages: ["mia-vip-of"], money: true, object: { type: "custom_order", id: "118" },
      evidence: { code: "K-118", state: "given", paidGrossMills: 120_000, paidNetMills: 96_000, payments: 1 },
      link: "/workboard/customs/K-118", agoMs: 11 * HOUR,
    },
    // ContentOps' findings (its hub-orders/matters.ts): a custom's copy outside the customs folder, a custom in the plan.
    {
      kind: "contentops.custom_copy", key: "contentops.custom_copy:demo-case-1", title: "Копия кастома CUS-217 лежит вне папки кастомов: Фото/2026-11/IMG_0412.jpg",
      object: { type: "contentops_case", id: "demo-case-1" },
      evidence: { model: "mia-hart", custom: "CUS-217", path: "Фото/2026-11/IMG_0412.jpg", source: "yadisk", seenAt: isoAt(now - 26 * HOUR), rule: "кастом и всё, что из него сделано, не ставится в фуп, сториз и на стену без цены" },
      agoMs: 26 * HOUR,
    },
    {
      kind: "contentops.custom_in_plan", key: "contentops.custom_in_plan:demo-row-1", title: "В плане ContentOps VID-88 из CUS-203 стоит на стене без цены: mia-1 · стена · завтра 18:00",
      pages: ["mia-1"], object: { type: "contentops_plan_row", id: "demo-row-1" },
      evidence: { model: "mia-hart", item: "VID-88", custom: "CUS-203", account: "mia-1", surface: "wall", slot: `${isoAt(now + DAY).slice(0, 10)} 18:00` },
      agoMs: 4 * HOUR,
    },
    // A new OnlyFans link without a source (traffic-link-fans.ts), as the check finds it.
    ...demoLinkUnboundSeeds(request),
    { kind: "agent.reminder", key: "agent.reminder:owner-1", title: "Генгар: цены на mia-2 не меняли 30 дней, пересмотрите перед выходными", pages: ["mia-2"], agoMs: 9 * HOUR },
    {
      kind: "people.access_idle", key: "people.access_idle:all", title: "Доступ без работы 30 дней: 3 страницы у 2 человек",
      evidence: { days: 30, activitySince: null, people: [{ person: "ivan-p", name: "Иван", pages: ["mia-of", "mia-vip-of"] }, { person: "kate-v", name: "Катя", pages: ["nova-1"] }] },
      link: "/workboard/team", agoMs: 4 * DAY,
    },
  );
  return seeds;
}

/** More of the same kinds, for a full screen (`matters-40`). */
function filler(count: number): Seed[] {
  const pages = ["mia-1", "mia-2", "mia-3", "nova-1", "ivy-1", "ivy-2", "mia-of", "mia-vip-of"];
  const out: Seed[] = [];
  for (let index = 0; index < count; index += 1) {
    const page = pages[index % pages.length]!;
    const pick = index % 5;
    if (pick === 0) out.push({ kind: "publication.draft", key: `publication.draft:${6000 + index}`, title: `Пост на утверждение: ${page}`, pages: [page], link: `/contentops/publications?page=${page}&publication=${6000 + index}&status=draft&window=all`, agoMs: (index + 1) * 47 * MIN });
    else if (pick === 1) out.push({ kind: "incident.open", key: `incident.open:${1000 + index}`, title: `Сбой: Сбор подписчиков ${page} не отвечает`, pages: [page], link: "/system/failures?page=all", agoMs: (index + 2) * 31 * MIN });
    else if (pick === 2) out.push({ kind: "people.agent_key_expiring", key: `people.agent_key_expiring:${30 + index}`, title: `Ключ агента истекает ${String(13 + (index % 6)).padStart(2, "0")}.11: агент-${index}`, link: "/system/agent-keys", agoMs: (index + 1) * 2 * HOUR });
    else if (pick === 3) out.push({ kind: "ledger.off_platform", key: `ledger.off_platform:${400 + index}`, title: `Мимо площадки, ${8 + (index % 5)} дней не в отчёте: ${page}`, pages: [page], money: true, evidence: { decisionId: 400 + index, netMills: 50_000 + index * 1000, saidBy: "alex.k", telegram: CHAT }, agoMs: (8 + (index % 5)) * DAY });
    else out.push({ kind: "agent.reminder", key: `agent.reminder:fill-${index}`, title: `Генгар: фан с ${page} ждёт ответа на вопрос о цене`, pages: [page], agoMs: (index + 3) * 23 * MIN });
  }
  return out;
}

/** The owner's six: one of each sort, for a calm screen (`matters-6`). */
function six(seeds: readonly Seed[]): Seed[] {
  const want = ["ledger.sale_question", "publication.draft", "send.held", "people.page_without_access", "ledger.check", "incident.open"];
  return want.map((kind) => seeds.find((seed) => seed.kind === kind)).filter((seed): seed is Seed => seed !== undefined);
}

/** An ordinary day: a handful of decisions among recurring notices. The busy fixture
 * still exercises disputes, refunds, held sends and all other Workboard handoffs. */
function ownerDay(request: DemoRequest, all: Seed[]): Seed[] {
  const now = request.now.getTime();
  const day = moscowDayOf(now);
  const monday = mondayOf(day);
  const week = isoWeekOf(monday);
  const pages = ["mia-1", "mia-2", "nova-1"];
  const seeds = all.filter(({ owner, kind }) => owner?.kind === "user" || owner?.role === "team_lead" || kind === "people.access_idle");
  const link = all.find((seed) => seed.kind === "traffic.link_unbound");
  if (link) seeds.push(link);
  const proposals = peopleHandlers.adminPeopleProposals?.({ ...request, query: { state: "open" } });
  if (proposals && !isDemoReply(proposals)) {
    for (const proposal of proposals.proposals) {
      const code = proposal.personCode;
      const newPerson = proposal.kind === "create";
      seeds.push({
        kind: "people.proposal_open", key: `people.proposal_open:${code}`, title: newPerson ? "Добавить сотрудника" : `Предложение агента о человеке: ${code === "den" ? "Денис" : code}`,
        evidence: { code, newPerson, proposals: 1, since: proposal.createdAt },
        link: newPerson ? "/people" : `/people/${code}`, agoMs: now - Date.parse(proposal.createdAt),
      });
    }
  }
  seeds.push(
    { kind: "content.week_approve", key: "content.week_approve:mia", title: `Утвердить план Mia на ${formatDayRange(monday, addDays(monday, 6))}`,
      evidence: { monday, week, url: `${CONTENTOPS_ORIGIN}/mia/plan/w/${week}` }, pages: ["mia-1"], agoMs: 2 * DAY },
    { kind: "content.schedule_gap", key: "content.schedule_gap:mia-1", title: "Пробелы в расписании mia-1",
      evidence: {
        date: addDays(day, -1), holes: Array.from({ length: 7 }, (_, i) => ({ date: addDays(day, i - 1), expected: 2, queued: 0 })),
      }, pages: ["mia-1"], agoMs: 12 * HOUR },
    { kind: "custom.overdue_owner", key: "custom.overdue_owner:all", title: "Кастом не выдан в срок",
      evidence: { count: 1, codes: ["CUS-0009"] }, link: "/workboard/customs/CUS-0009", agoMs: DAY },
    { kind: "people.off_team", key: "people.off_team:all", title: "Сотрудник выходит на смены вне своей команды",
      link: "/workboard/team", pages: ["nova-1"], agoMs: 3 * DAY },
  );
  for (const [check, name, summary, severity, days] of [
    ["card_anchors", "остатки по картам", "Остаток по двум картам расходится с выпиской. Проверьте последние списания.", "urgent", 2],
    ["bybit_cash", "остаток в кассе", "Баланс кошелька расходится с учётом. Проверьте последние переводы.", "urgent", 1],
    ["source", "загрузка выписки", "По одному счёту нет свежей выписки.", "warn", 2],
    ["deposit", "заявки на пополнение", "Одно поступление без заявки.", "warn", 3],
    ["sync", "сверка отчётов", "Отчёт за прошлую неделю ещё не подтверждён.", "warn", 4],
  ] as const) {
    seeds.push({ kind: "ledger.check", key: `ledger.check:${check}`, title: `Проверка не пройдена · ${name}`, money: true,
      evidence: { check, name, severity, summary, failingSince: isoAt(now - days * DAY) }, agoMs: days * DAY });
  }
  for (const [i, page] of pages.entries()) {
    for (let j = 0; j < 6; j++) {
      const status = j < 3 ? "draft" : "unknown";
      const publicationId = 8800 + i * 6 + j;
      const agoMs = (12 + j + i) * DAY;
      const title = status === "draft" ? "Пост на утверждение" : "Исход публикации неизвестен";
      seeds.push({ kind: `publication.${status}`, key: `publication.${status}:${publicationId}`, title: `${title} · ${page}`,
        pages: [page], evidence: { publicationId, publishAt: isoAt(now - agoMs), kind: "fyp_post", version: 1 },
        link: `/contentops/publications?page=${page}&publication=${publicationId}&status=${status}&window=all`, agoMs });
    }
  }
  for (const entry of notificationsIncidents({ ...request, query: { status: "open", limit: "200" } }).items) {
    seeds.push({
      kind: "incident.open", key: `incident.open:${entry.id}`, title: entry.errorSummary ?? "Сбой",
      pages: entry.pageLabel ? [entry.pageLabel] : [],
      evidence: {
        incidentId: entry.id, incidentKind: entry.kind, incidentKey: entry.incidentKey,
        openedAt: entry.openedAt, platform: entry.platform,
      },
      link: "/system/failures?page=all", agoMs: now - Date.parse(entry.openedAt),
    });
  }
  for (const routine of ["Обновление отчётов", "Проверка расписания", "Проверка источников"]) {
    seeds.push({ kind: "routine.silent", key: `routine.silent:${seeds.length}`, title: `Нет ответа · ${routine}`, agoMs: 6 * HOUR, link: "/system/state" });
  }
  for (let i = 0; i < 4; i++) {
    seeds.push({ kind: "contentops.custom_copy", key: `contentops.custom_copy:case-${i}`, title: `Копия CUS-002${i} вне папки кастомов`,
      pages: ["mia-1"], evidence: { model: "mia" }, agoMs: (i + 15) * DAY });
  }
  return seeds;
}

/** The matters the demo's viewer reads, by the server's rule: the owner every one, a team lead their role's on their pages, a chatter their own. */
function visible(request: DemoRequest): Matter[] {
  const now = request.now.getTime();
  const scenario = request.scenario ?? "";
  const all = standing(request).filter((seed) => !(seed.kind === "chargeback.review" && acknowledged.has(Number(seed.evidence?.eventId))));
  let seeds: Seed[];
  if (scenario === "matters-0") seeds = [];
  else if (scenario === "matters-owner" && request.role === "owner") seeds = ownerDay(request, all);
  else if (scenario === "matters-partial") seeds = [];
  else if (scenario === "matters-6") seeds = six(all);
  else if (scenario === "matters-40") seeds = [...all, ...filler(Math.max(0, 40 - all.length))];
  else seeds = all;
  const chatter = DEMO_USERS.find((user) => user.role === "chatter" && user.active)!;
  if (scenario === "shift-inbox") {
    const owner = { kind: "user" as const, userId: chatter.id, username: chatter.username, displayName: chatter.name };
    seeds = all.filter((seed) => seed.kind === "sale.claim");
    seeds.push({
      kind: CUSTOM_FINDING_KIND, key: "custom.finding:501", owner, agoMs: 30 * HOUR, pages: ["mia-1"],
      title: "Кастом без заказа", link: "/workboard/customs?finding=501",
    });
  } else if (scenario !== "matters-0") {
    // The chatter's own: one in the calm scenario, five otherwise (the strip shows three and unfolds the rest).
    const own = [
      ["Генгар: ответьте в «Обучалке» про смену 10 нояб.", 5 * HOUR],
      ["Отдайте фану Dennis кастом CUS-0014: файл у вас в «Кастомах»", 9 * HOUR],
      ["Генгар: уточните у фана Ivan K. цену за видео до вечера", 26 * HOUR],
      ["Генгар: фан Lars P. ждёт ответа про оплату после выходных", 2 * DAY],
      ["Проверьте, ушло ли приветствие фану Theo C.", 40 * MIN],
    ] as const;
    for (const [index, [title, agoMs]] of own.slice(0, scenario === "matters-6" ? 1 : own.length).entries()) {
      seeds.push({
        kind: "agent.reminder", key: `agent.reminder:${chatter.username}-${index}`, title, pages: ["mia-1"],
        owner: { kind: "user", userId: chatter.id, username: chatter.username, displayName: chatter.name }, agoMs,
      });
    }
    // Their post in «Отчётность» whose sum the ledger cannot accrue (`report.post_fix`): the newest posted day before
    // the shifts were handed in at Hub (5 days, shift-reports.ts), whose row in «Мои смены» opens to the post.
    const handedFrom = isoAt(now - 5 * DAY).slice(0, 10);
    const changed = demoReportDays(request.now)
      .filter((day) => day.user.id === chatter.id && day.date < handedFrom && day.pages.some((one) => one.postedMills !== null))
      .sort((left, right) => right.date.localeCompare(left.date))[0];
    if (changed && scenario !== "matters-6") {
      seeds.push({
        kind: "report.post_fix", key: `report.post_fix:${changed.posts[0]?.id ?? 8840}`,
        title: `Отчёт за ${formatDay(`${changed.date}T12:00:00+03:00`)} не начислен: строки аккаунтов не дают итог. Поправьте пост в «Отчётности»`,
        pages: changed.pages.map((one) => one.pageLabel),
        owner: { kind: "user", userId: chatter.id, username: chatter.username, displayName: chatter.name },
        evidence: { postId: changed.posts[0]?.id ?? 8840, reportDate: changed.date, day: changed.date, flags: ["sum_mismatch"] },
        link: `/workboard/my/shifts?week=${changed.date}&report=${changed.date}`, agoMs: 4 * HOUR,
      });
    }
  }
  // What waits for the person who leads customs (the invented agency's: kate.v): the owner reads it as oversight.
  const lead = DEMO_USERS.find((user) => user.username === "kate.v")!;
  if (scenario !== "matters-0") {
    seeds.push(
      {
        kind: "custom.not_at_model", key: "custom.not_at_model:CUS-0012", title: "Кастом CUS-0012 оплачен и сутки не у модели: mia-1", pages: ["mia-1"],
        owner: { kind: "user", userId: lead.id, username: lead.username, displayName: lead.name }, link: "/workboard/customs/CUS-0012", agoMs: 26 * HOUR,
      },
      {
        kind: "custom.overdue", key: "custom.overdue:CUS-0009", title: "Кастом CUS-0009 просрочен: mia-3", pages: ["mia-3"],
        owner: { kind: "user", userId: lead.id, username: lead.username, displayName: lead.name }, link: "/workboard/customs/CUS-0009", agoMs: 2 * DAY,
      },
    );
  }
  const matters = seeds.map((seed) => matterOf(seed, idOf(seed.key), now));
  // Whose: the viewer's own user, or a role they hold. The invented agency has team leads, so the owner is not the
  // acting team lead: the team lead's matters wait for them, and the owner reads them as oversight.
  const owner = DEMO_USERS.find((user) => user.role === "owner")!;
  if (request.role === "owner") {
    return matters.map((matter) => ({ ...matter, mine: matter.owner.kind === "role" ? matter.owner.role === "owner" : matter.owner.userId === owner.id }));
  }
  const pages = viewerPages(request);
  if (request.role === "team_lead") {
    return matters.filter((matter) => !matter.money && matter.owner.kind === "role" && matter.owner.role === "team_lead"
      && (matter.pageLabels.length === 0 || matter.pageLabels.some((label) => pages?.includes(label)))).map((matter) => ({ ...matter, mine: true }));
  }
  return matters.filter((matter) => !matter.money && matter.owner.kind === "user" && matter.owner.userId === chatter.id).map((matter) => ({ ...matter, mine: true }));
}

const MIRRORED = [
  "publication.draft", "publication.unknown", "ledger.sale_question", "ledger.report_post", "ledger.paid_day_changed",
  "send.held", "page.login_needed", "incident.open", "extension.critical", "history.request",
];
const CHECKS = [
  "people.left_with_access", "people.login_unlinked", "people.no_pay_terms", "people.no_working_page", "people.page_without_access",
  "people.access_idle", "people.agent_key_expiring", "people.proposal_open", "ledger.check", "ledger.sheet_column", "ledger.off_platform",
  "traffic.link_unbound",
];

const inView = (request: DemoRequest, matter: Matter) => request.query.view !== "inbox" || matter.kind !== CUSTOM_FINDING_KIND;

function mattersList(request: DemoRequest): ListAnswer {
  const matters = visible(request);
  const counts = new Map<string, number>();
  for (const matter of matters) counts.set(matter.kind, (counts.get(matter.kind) ?? 0) + 1);
  const known = request.role === "owner" ? [...MIRRORED, ...CHECKS] : request.role === "team_lead" ? ["send.held"] : [];
  const kinds = [...new Set([...known, ...counts.keys()])].sort().map((kind) => ({
    kind,
    open: counts.get(kind) ?? 0,
    checked: request.scenario === "matters-partial" && kind === "ledger.check" ? "no" as const : known.includes(kind) ? "yes" as const : "not_mirrored" as const,
    checkedAt: known.includes(kind) && request.scenario !== "matters-partial" ? isoAt(request.now.getTime() - MIN) : null,
  }));
  return { matters: matters.filter((matter) => inView(request, matter)), kinds, serverNow: request.now.toISOString() };
}

function mattersWaiting(request: DemoRequest): WaitingAnswer {
  // Only what waits for the viewer themself (a chatter: their own); the owner here holds no team lead's role.
  const matters = visible(request).filter((matter) => matter.mine && inView(request, matter));
  // The list's groups, as Hub counts them (the one table), for every role: the Home's chips and the number.
  const waiting = matters.filter((matter) => !MATTER_INFO_KINDS.includes(matter.kind));
  const groups = WAITING_GROUPS.filter((group) => group.id !== "info").flatMap((group) => {
    const inGroup = waiting.filter((matter) => waitingGroupOf(matter.kind) === group.id);
    const tone = worstWaitingTone(inGroup.map((matter) => waitingToneOf(matter.kind)));
    const list = request.role === "owner" ? HUB_WAITING_PATH : WORKBOARD_WAITING_PATH;
    return inGroup.length === 0 ? [] : [{ id: group.id, title: group.title, count: inGroup.length, checked: true, tone, to: waitingGroupLink(group.id, list), product: group.product }];
  });
  // By product, as Hub sums them (matters.ts buildWaitingProducts): the Home's tiles and Workboard's number.
  const products = WAITING_PRODUCTS.flatMap((product) => {
    const own = groups.filter((group) => group.product === product.id);
    if (own.length === 0) return [];
    const ids = new Set(own.map((group) => group.id));
    const oldest = waiting.filter((matter) => ids.has(waitingGroupOf(matter.kind)))
      .map((matter) => ({ title: matter.title, since: waitingSinceOf(matter, request.now.getTime()), link: matter.link }))
      .sort((left, right) => left.since.localeCompare(right.since))[0] ?? null;
    return [{
      id: product.id, title: product.title, count: own.reduce((sum, group) => sum + group.count, 0), checked: true,
      tone: worstWaitingTone(own.map((group) => group.tone)), oldest,
    }];
  });
  return {
    active: true,
    groups,
    products,
    total: groups.reduce((sum, group) => sum + group.count, 0),
    failed: request.scenario === "matters-partial" ? ["ledger"] : [],
    customOrders: 0,
    serverNow: request.now.toISOString(),
  };
}

/** «Проверено» on a chargeback: the demo answers as Hub would, the line stays (the demo writes nothing). */
/** «Проверено», in memory. */
const acknowledged = new Set<number>();

function paymentReversalAck(request: DemoRequest): KernelOperationResponse<"paymentReversalAck"> {
  const id = Number(request.params.id);
  acknowledged.add(id);
  return {
    event: { id, state: "linked", acknowledgedAt: request.now.toISOString() },
    matter: { key: `chargeback.review:${id}`, transition: "closed" },
  };
}

export const mattersHandlers: DemoHandlers = { mattersList, mattersWaiting, paymentReversalAck };
