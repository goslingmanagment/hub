import { productsOf } from "../../contracts/src/products.ts";
import { hoursAgo, iso, type DemoHandlers, type DemoRequest } from "../core.ts";
import { DEMO_OFAPI_OFF_AT, DEMO_PAGES, demoUserByRole, type DemoPage } from "../world.ts";
import { NEWCOMER, newcomerPages, signedInAsNewcomer } from "./person-start.ts";

function principal(request: DemoRequest) {
  // A newcomer's stage named (person-start.ts): the chatter is Ника, with the pages of that stage.
  const user = signedInAsNewcomer(request)
    ? { id: NEWCOMER.userId, username: NEWCOMER.username, role: "chatter" as const, pages: newcomerPages(request.scenario) }
    : demoUserByRole(request.role);
  return {
    authMethod: "session" as const,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      mustChangePassword: false,
      assignedPages: DEMO_PAGES.filter((page) => user.pages.includes(page.label)
        || (request.scenario === "source-chatter" && user.role === "chatter" && page.label === "mia-vip-of")).map(pageRef),
    },
    // The products' switcher, as the server answers (a narrow session: Workboard alone).
    products: productsOf({ role: user.role, narrow: request.narrow === true }),
    // Workboard lists Money from this flag. Match the demo chatter's accountPay and its pay-off scenario.
    ownMoney: request.role === "chatter" && request.scenario !== "pay-off",
    // The teams (products package T, model ids): the team lead leads «Mia Hart»; a chatter works it, and leads it too in
    // the scenario `chatter-lead` (`hub-demo-scenario`), as a chatter with a «ведёт команду» record.
    teams: user.role === "team_lead" ? { mine: [], view: [], lead: [1] }
      : user.role === "chatter" ? { mine: [1], view: [], lead: chatterLeads(request) ? [1] : [] }
        : { mine: [], view: [], lead: [] },
  };
}

/** The demo's chatter leads «Mia Hart» by a record (scenario `chatter-lead`). */
export function chatterLeads(request: DemoRequest): boolean {
  return request.role === "chatter" && request.narrow !== true && request.scenario === "chatter-lead";
}

function pageRef(page: DemoPage) {
  return { id: page.id, label: page.label, platform: page.platform, modelSlug: page.modelSlug, modelName: page.modelName };
}

/** On production it is empty on an OnlyFans page and on a Telegram one. */
function lastLightSync(page: DemoPage, now: Date): string | null {
  return page.platform === "fansly" ? iso(hoursAgo(now, page.health === "attention" ? 5.2 : 0.3)) : null;
}

function syncUx(page: DemoPage, now: Date) {
  if (page.platform === "telegram") {
    return {
      state: "off" as const,
      label: "Сбор не нужен",
      headline: "Hub не собирает данные Telegram",
      detail: null,
      progressLabel: null,
      nextRetryAt: null,
      updatedAt: null,
      requiresAction: false,
    };
  }
  if (page.health === "off") {
    return {
      state: "off" as const,
      label: "Нет доступа",
      headline: "Сбор OnlyFans выключен",
      detail: "Доступ к OnlyFans через сервис выключен с 1 ноября.",
      progressLabel: null,
      nextRetryAt: null,
      updatedAt: iso(new Date(DEMO_OFAPI_OFF_AT)),
      requiresAction: false,
    };
  }
  if (page.health === "attention") {
    return {
      state: "attention" as const,
      label: "Нужен вход",
      headline: "Fansly вышел из аккаунта",
      detail: "Fansly signed the page's browser out; a new login is needed.",
      progressLabel: null,
      nextRetryAt: null,
      updatedAt: iso(hoursAgo(now, 5.2)),
      requiresAction: true,
    };
  }
  return {
    state: "healthy" as const,
    label: "В порядке",
    headline: "Данные свежие",
    detail: null,
    progressLabel: null,
    nextRetryAt: null,
    updatedAt: iso(hoursAgo(now, 0.2)),
    requiresAction: false,
  };
}

export const shellHandlers: DemoHandlers = {
  me: (request) => principal(request),
  login: (request) => principal(request),
  logout: () => ({ ok: true as const }),

  pages: (request) => {
    const labels = new Set(principal(request).user.assignedPages.map((page) => page.label));
    return DEMO_PAGES.filter((page) => labels.has(page.label)).map((page) => ({
      ...pageRef(page),
      username: page.username,
      displayName: page.displayName,
      followerCount: { value: page.followers, available: page.followers !== null },
      subscriberCount: { value: page.subscribers, available: true },
      lastLightSyncAt: lastLightSync(page, request.now),
      lastFollowerSyncAt: page.platform === "fansly" ? iso(hoursAgo(request.now, page.health === "attention" ? 5.2 : 1)) : null,
    }));
  },

  // «Фаны» (products package M): the pages whose fans the viewer reads; in the demo, the pages the role reaches.
  fanPages: (request) => shellHandlers.pages!(request),

  adminConnections: (request) => DEMO_PAGES.map((page) => ({
    ...pageRef(page),
    username: page.username,
    displayName: page.displayName,
    connectionStatus: page.health === "off" ? "expired" as const : page.health === "attention" ? "stale" as const : "active" as const,
    lastLightSyncAt: lastLightSync(page, request.now),
    lastFollowerSyncAt: page.platform === "fansly" ? iso(hoursAgo(request.now, page.health === "attention" ? 5.2 : 1)) : null,
    lastSyncError: page.health === "off" ? "Сбор OnlyFans выключен" : null,
    subscriberCount: { value: page.subscribers, available: true },
    followerCount: { value: page.followers, available: page.followers !== null },
    proxyUrl: page.platform === "fansly" ? "socks5://proxy.demo.invalid:1080" : null,
    proxyHasAuth: page.platform === "fansly",
    syncUx: syncUx(page, request.now),
  })),
};
