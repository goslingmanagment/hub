import { isHubBeta, routerPath } from "./hubEdition.js";

/** Preserve the report and its filtered list while exploring a traffic
 * source or link. Direct URLs and other sections always start fresh. */
const base = "/traffic/sources";
let lastQuery = "";
let lastScroll: number | null = null;

export function rememberTraffic(search: string) {
  lastQuery = search;
  lastScroll = window.scrollY;
}

export function scopedTraffic(path: string, label?: string | null) {
  return label ? path + "?scope=" + encodeURIComponent(label) : path;
}

export function trafficBackLink(path: string) {
  if (!isHubBeta || path !== base) return path;
  const { search } = window.location;
  const pathname = routerPath(window.location.pathname);
  if (pathname === base) return path + search;
  if (pathname !== "/traffic" && !pathname.startsWith("/traffic/")) return path;
  const query = new URLSearchParams(search);
  const scope = query.get("scope") || query.get("page");
  if (scope && new URLSearchParams(lastQuery).get("scope") !== scope) return scopedTraffic(path, scope);
  return path + lastQuery;
}

export function restoreTraffic(search: string) {
  if (search === lastQuery && lastScroll !== null && lastScroll > 0) window.scrollTo({ top: lastScroll, behavior: "instant" });
  lastQuery = search;
  lastScroll = null;
}
