import { WORKBOARD_PATH } from "@agency_hub_core/ui/screens";

/** Only the document URL selects the edition. Menu entries, assets and the extension stay canonical. */
export const BETA_ENABLED = true;
export const PRODUCT_BASE = WORKBOARD_PATH.slice(0, -1);
const base = import.meta.env.BASE_URL.replace(/\/$/, "");
const betaBase = base + "/beta";
const path = typeof window === "undefined" ? "" : window.location.pathname;
const requested = path === betaBase || path.startsWith(betaBase + "/");
export const beta = BETA_ENABLED && requested;
export const routerBase = beta ? betaBase : base;

export function startEdition() {
  if (beta) document.documentElement.dataset.wbEdition = "beta";
  else if (requested) {
    const { search, hash } = window.location;
    window.history.replaceState(window.history.state, "", base + (path.slice(betaBase.length) || "/") + search + hash);
  }
}

export function switchHref(location: { pathname: string; search: string; hash: string }, hasSources: boolean) {
  const { pathname, search, hash } = location;
  if (beta && pathname.replace(/\/$/, "") === "/reactivation") {
    if (!hasSources) return base + "/today";
    const params = new URLSearchParams(search);
    for (const key of ["mode", "pulseModel", "pulsePage", "queue", "member"]) params.delete(key);
    return base + pathname + (params.size ? "?" + params.toString() : "") + hash;
  }
  return (beta ? base : betaBase) + pathname + search + hash;
}
