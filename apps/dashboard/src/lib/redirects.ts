/**
 * Every old address of the console and where it lives now (design/ia.md §8.2).
 *
 * A promise to the owner: an old bookmark, a link in a message and the browser's
 * history land where they always did, with their query parameters, their anchor
 * and their navigation state. A redirect only navigates: it never writes, and
 * rights are checked by the route it lands on.
 */
import { matchPath } from "react-router";
import { ALL_PAGES_PARAM } from "@agency_hub_core/ui/console/pageParam";
import { decodedPath, pathSegment } from "@agency_hub_core/ui/path";
import { teamPeopleInHub, teamToWorkboard } from "./workboard.js";

export type RouteParams = Readonly<Record<string, string | undefined>>;

export interface LegacyRule {
  /** A path pattern of the new address, or a function of the old one's params and
   *  query. The function may change `query` (it is the target's query). */
  to: string | ((params: RouteParams, query: URLSearchParams) => string);
  /** Old parameter → new parameter. */
  rename?: Readonly<Record<string, string>>;
  /** This parameter holds a number of days: its value + "d" goes to `period`. */
  days?: string;
  /** `:pageLabel` of the old path → `?page=`. */
  pageFromPath?: boolean;
  /** Fixed parameters of the target. */
  set?: Readonly<Record<string, string>>;
  /** Removed after `to` ran, since `to` may read them. */
  drop?: readonly string[];
  /** A fixed anchor; otherwise the old one is kept. */
  hash?: string;
  /** The anchor when the old address has none: a section of a screen of sections (`/system/dev#queue`). */
  anchor?: string;
}

export interface LegacyTarget {
  pathname: string;
  search: string;
  hash: string;
}

function fillPath(pattern: string, params: RouteParams): string {
  return pattern.replace(/:([A-Za-z]+)/g, (_, name: string) => pathSegment(params[name] ?? ""));
}

/** Where a rule takes this old address. Keeps every parameter it was not told to touch. */
export function legacyTarget(rule: LegacyRule, params: RouteParams, search: string, hash: string): LegacyTarget {
  const query = new URLSearchParams(search);
  for (const [from, to] of Object.entries(rule.rename ?? {})) {
    const value = query.get(from);
    if (value !== null) {
      query.delete(from);
      query.set(to, value);
    }
  }
  if (rule.days) {
    const value = query.get(rule.days);
    if (value !== null) {
      query.delete(rule.days);
      query.set("period", `${value}d`);
    }
  }
  if (rule.pageFromPath && params.pageLabel !== undefined) query.set("page", params.pageLabel);
  for (const [key, value] of Object.entries(rule.set ?? {})) query.set(key, value);
  const target = typeof rule.to === "function" ? rule.to(params, query) : fillPath(rule.to, params);
  // A target may name its section itself: `/system/onlyfans-api#collection`.
  const [pathname = "", section] = target.split("#");
  for (const name of rule.drop ?? []) query.delete(name);
  const text = query.toString();
  return { pathname, search: text ? `?${text}` : "", hash: rule.hash ?? (hash || (section ? `#${section}` : rule.anchor ?? "")) };
}

/** Hub stood at `/beta` beside the old console until 2026-12-25: the same path without it, never another site's (`/beta//x`). */
export function withoutBeta(pathname: string): string {
  return pathname.replace(/^\/beta(?:\/+|$)/, "/");
}

/** Addresses that are only old now: a route of their own, numbers as in §8.2. */
export const LEGACY_ROUTES: ReadonlyArray<LegacyRule & { path: string }> = [
  {
    path: "transactions", // 2
    rename: { pageLabel: "page" },
    // An old link without dates meant the whole history and every operation, and one
    // without a page meant every page: the sum it opens must stay the sum it promised,
    // whatever filter is remembered (design/ia.md §8.2).
    to: (_, query) => {
      if (!query.has("from") && !query.has("to")) query.set("period", "all");
      if (!query.has("reportableOnly")) query.set("reportableOnly", "false");
      if (!query.has("page")) query.set("page", ALL_PAGES_PARAM);
      return "/money/transactions";
    },
  },
  { path: "pages", to: "/settings/pages" }, // 3
  // A page's card left on 12.11: the page is a filter. Its «Сводка» is Главная on the page (the block of
  // operations of an old address goes to Операции: pageCardLegacyRule), its tabs found their sections.
  { path: "pages/:pageLabel", to: "/", pageFromPath: true },
  { path: "pages/:pageLabel/account", to: "/settings/pages/:pageLabel/account" },
  { path: "pages/:pageLabel/browser-login", to: "/settings/pages/:pageLabel/login" },
  { path: "pages/:pageLabel/promo", to: "/traffic/promo", pageFromPath: true },
  { path: "pages/:pageLabel/mass-messages", to: "/workboard/sales/mass", pageFromPath: true },
  { path: "pages/:pageLabel/subscribers", to: "/workboard/fans/subscribers", pageFromPath: true }, // 5
  { path: "pages/:pageLabel/followers", to: "/workboard/fans/followers", pageFromPath: true }, // 6
  { path: "pages/:pageLabel/top-supporters", to: "/workboard/fans", pageFromPath: true }, // 7
  { path: "pages/:pageLabel/deleted-fans", to: "/workboard/fans/gone", pageFromPath: true }, // 8
  { path: "pages/:pageLabel/profile", to: "/settings/pages/:pageLabel/account" }, // 9
  { path: "pages/:pageLabel/settings", to: "/settings/pages/:pageLabel/account", hash: "#fansly-settings" }, // 10
  { path: "pages/:pageLabel/spender-autolists/:bucketKey", to: "/workboard/fans/by-spend/:bucketKey", pageFromPath: true }, // 11
  { path: "pages/:pageLabel/fans/:platform/:platformUserId", to: "/workboard/fans/:pageLabel/:platform/:platformUserId" }, // 12
  { path: "browser-profiles/new", to: "/settings/pages/connect", rename: { page: "forPage" } }, // 13
  { path: "browser-profiles/:profileId", to: "/settings/pages/connect/:profileId" }, // 14
  {
    path: "ofapi-marketing", // 15, 16
    to: (_, query) => {
      const page = query.get("page");
      query.delete("page");
      if (page) query.set("page", page);
      return page ? "/traffic/promo" : "/system/onlyfans-api";
    },
  },
  { path: "ofapi-media", to: "/system/onlyfans-api", anchor: "#media" }, // 17
  { path: "ofapi-exports", to: "/system/onlyfans-api", anchor: "#exports" }, // 18
  { path: "ofapi-actions", to: "/system/onlyfans-api", anchor: "#actions" }, // 19
  { path: "ofapi-credits", to: "/money/costs/onlyfans-api" }, // 20
  { path: "usage", to: "/money/costs/ai" }, // 21
  { path: "ai-spend", to: "/money/costs/ai" }, // 22
  // Публикации are ContentOps' since package C2: Hub's hop (ToContentops) with every parameter.
  { path: "publication-settings", to: "/contentops/publications", set: { panel: "settings" } }, // 23
  { path: "publications", to: "/contentops/publications" },
  { path: "content", to: "/contentops/publications" },
  // 24–31, the old addresses of «Команда»: Workboard's now (lib/workboard.ts).
  { path: "agent-hydration", to: "/system/history-requests" }, // 32
  { path: "incidents", to: "/system/failures" }, // 33
  { path: "analytics", to: "/stats", rename: { range: "period" } }, // 34
  { path: "notifications", drop: ["tab"], to: (_, query) => (query.get("tab") === "incidents" ? "/system/failures" : "/settings/notifications") }, // 39, 40
  { path: "dev", to: "/system/dev", anchor: "#log" }, // 58
  { path: "dev/log", to: "/system/dev", anchor: "#log" }, // 59
  { path: "dev/queue", to: "/system/dev", anchor: "#queue" }, // 60
  { path: "dev/db-stats", to: "/system/dev", anchor: "#database" }, // 61
  { path: "dev/incidents", to: "/system/dev", set: { problems: "1" }, anchor: "#log" }, // 62
  {
    path: "dev/sync-status", // 63, 64
    to: (_, query) => {
      const run = query.get("runId");
      query.delete("runId");
      return run ? `/system/dev/log/${pathSegment(run)}` : "/system/dev#log";
    },
  },
  { path: "dev/client-health", to: "/system/dev", anchor: "#extension" }, // §7.1, row 50
  // The six screens of «Для разработчика» are one screen «Разработчик» of sections (12.11); a run stays a page.
  { path: "system/dev/log", to: "/system/dev", anchor: "#log" },
  { path: "system/dev/queue", to: "/system/dev", anchor: "#queue" },
  { path: "system/dev/database", to: "/system/dev", anchor: "#database" },
  { path: "system/dev/extension", to: "/system/dev", anchor: "#extension" },
  { path: "system/dev/config", to: "/system/dev", anchor: "#config" },
  // The six screens of the OnlyFans API are one screen of sections (12.11): each old address opens its section.
  { path: "system/onlyfans-api/collection", to: "/system/onlyfans-api", anchor: "#collection" },
  { path: "system/onlyfans-api/tools", to: "/system/onlyfans-api", anchor: "#tools" },
  { path: "system/onlyfans-api/media", to: "/system/onlyfans-api", anchor: "#media" },
  { path: "system/onlyfans-api/exports", to: "/system/onlyfans-api", anchor: "#exports" },
  { path: "system/onlyfans-api/actions", to: "/system/onlyfans-api", anchor: "#actions" },
  // The roots of the new sections (65–69).
  { path: "money", to: "/money/month" },
  { path: "money/income", to: "/" },
  { path: "money/costs", to: "/money/costs/ai" },
  { path: "settings/ai", to: "/settings/ai/personas" },
  { path: "system", to: "/system/collection" },
];

// Addresses that are alive, or old with a parameter of their own: the same path
// is a new screen, some of its old parameters are not.

/** `/pages/:pageLabel`: the old block of operations (4); without it the rule above (Главная on the page). */
export function pageCardLegacyRule(query: URLSearchParams): LegacyRule | null {
  return query.has("type") || query.has("txOffset")
    ? { to: "/money/transactions", pageFromPath: true, rename: { txOffset: "offset" }, set: { period: "all", reportableOnly: "false" } }
    : null;
}

/** `/stats`: the old tabs and days (35–38). */
export function statsLegacyRule(query: URLSearchParams): LegacyRule | null {
  const tab = query.get("tab");
  if (tab === null && !query.has("days")) return null;
  return {
    days: "days",
    drop: ["tab"],
    to: tab === "content" ? "/contentops/stats" : tab === "audience" ? "/stats/audience" : "/stats",
  };
}

const SETTINGS_TAB_TARGET: Readonly<Record<string, string>> = {
  pages: "/settings/pages",
  models: "/settings/pages",
  credentials: "/settings/pages",
  // The staff list was the registry: Hub «Люди» (products plan §4.3).
  users: "/people",
  personas: "/settings/ai/personas",
  notifications: "/settings/notifications",
  collection: "/system/onlyfans-api#collection",
  ofapi: "/system/onlyfans-api#tools",
  agentKeys: "/system/agent-keys",
  features: "/settings/ai/features",
  configuration: "/system/dev#config",
  engine: "/system/collection",
  sync: "/system/collection",
};

/** `/settings`: every old `?tab=` (41–57); a new settings screen has its own path. */
export const SETTINGS_INDEX_RULE: LegacyRule = {
  drop: ["tab"],
  to: (_, query) => {
    const tab = query.get("tab") ?? "";
    const page = query.get("page");
    query.delete("page");
    if ((tab === "engine" || tab === "sync") && page) return `/system/collection/${pathSegment(page)}`;
    const feature = query.get("feature");
    if (tab === "configuration" && feature) {
      query.delete("feature");
      return `/settings/ai/features/${pathSegment(feature)}`;
    }
    return SETTINGS_TAB_TARGET[tab] ?? "/settings/pages";
  },
};

/**
 * The address an old one lands on, or null if this address is not an old one.
 * The table test reads this; the routes in routes/legacy.tsx and
 * routes/ToWorkboard.tsx apply the same rules.
 */
export function resolveLegacyUrl(url: string, today?: string): string | null {
  const people = teamPeopleInHub(url);
  if (people !== null) return people;
  const workboard = teamToWorkboard(url, today);
  if (workboard !== null) return workboard;
  const parsed = new URL(url, "https://hub.invalid");
  const { search, hash } = parsed;
  const pathname = decodedPath(parsed.pathname);
  const query = new URLSearchParams(search);
  const live = matchPath({ path: "/stats", end: true }, pathname) ? statsLegacyRule(query)
    : matchPath({ path: "/settings", end: true }, pathname) ? SETTINGS_INDEX_RULE
      : null;
  if (live) return printTarget(legacyTarget(live, {}, search, hash));
  const card = matchPath({ path: "/pages/:pageLabel", end: true }, pathname);
  if (card && pathname !== "/pages/") {
    const rule = pageCardLegacyRule(query);
    if (rule) return printTarget(legacyTarget(rule, card.params, search, hash));
  }
  for (const rule of LEGACY_ROUTES) {
    const match = matchPath({ path: `/${rule.path}`, end: true }, pathname);
    if (match) return printTarget(legacyTarget(rule, match.params, search, hash));
  }
  return null;
}

function printTarget(target: LegacyTarget): string {
  return `${target.pathname}${target.search}${target.hash}`;
}
