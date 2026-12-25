import type { useDashboardShell } from "@/components/layout/DashboardShellContext";
import { PLATFORM_WORD } from "@agency_hub_core/ui/console/PlatformBadge";
import { ruPlural } from "@agency_hub_core/look/plural";
import { matches, METRICS } from "./report";
import { FIELDS } from "./fanslyReport";

export type Account = ReturnType<typeof useDashboardShell>["pages"][number];
export type Model = { slug: string; name: string; pages: Account[] };
export type Patch = Record<string, string | number | null>;
export type Navigation = {
  params: URLSearchParams;
  update: (patch: Patch) => void;
};
export const DIRECTORY = "/traffic/sources";
export const supported = (page: Account) => page.platform === "fansly" || page.platform === "onlyfans";
export const accountName = (page: Account) => page.username ? "@" + page.username.replace(/^@/, "") : "";
export const pagesText = (n: number) => `${n} ${ruPlural(n, "страница", "страницы", "страниц")}`;

/** The catalog is already in the owner's order. Never use a traffic row to
 * decide whether a page belongs in the directory. */
export function groupPages(pages: Account[]): Model[] {
  const groups = new Map<string, Model>();
  for (const page of pages) {
    const slug = page.modelSlug || page.modelName;
    const model = groups.get(slug) ?? { slug, name: page.modelName || slug || "Без модели", pages: [] };
    model.pages.push(page);
    groups.set(slug, model);
  }
  return [...groups.values()];
}

export function visibleModels(models: Model[], platform: string, search: string): Model[] {
  return models.flatMap((model) => {
    const pages = model.pages.filter((page) => (!platform || page.platform === platform)
      && matches(search, model.name, model.slug, page.label, accountName(page), PLATFORM_WORD[page.platform]));
    return pages.length ? [{ ...model, pages }] : [];
  });
}

export function target(params: URLSearchParams, patch: Patch): string {
  const next = new URLSearchParams(params);
  // Links to the former chart tab open the combined report.
  if (next.get("view") === "trend") next.delete("view");
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === "") next.delete(key);
    else next.set(key, String(value));
  }
  return DIRECTORY + (next.size ? "?" + next : "");
}

export function directoryHref(params: URLSearchParams, page?: Account) {
  const scope = page?.label;
  const next = new URLSearchParams();
  // Share period and compatible view preferences. Drop source-specific
  // filters and clear directory filters when jumping to a different account.
  const switching = scope && params.has("scope") && params.get("scope") !== scope;
  for (const name of ["find", "network", "span", "back", "view", "m"]) {
    if (!scope && (name === "m" || name === "view")) continue;
    if (switching && (name === "find" || name === "network")) continue;
    const value = params.get(name);
    if (name === "view" && value === "partners" && page?.platform !== "onlyfans") continue;
    if (name === "m" && page && value) {
      const of = page.platform === "onlyfans";
      const field = value === "money" || value === "grossMills" ? (of ? "money" : "grossMills") : value;
      if ((of ? METRICS : FIELDS).some((key) => key === field)) {
        next.set(name, field);
      }
    } else if (value) next.set(name, value);
  }
  return target(next, { scope: scope ?? null });
}
