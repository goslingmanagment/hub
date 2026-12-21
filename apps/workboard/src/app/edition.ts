import { WORKBOARD_PATH } from "@agency_hub_core/ui/screens";

/** Only the document URL selects the edition. Menu entries, assets and the extension stay canonical. */
export const BETA_ENABLED = true;
export const PRODUCT_BASE = WORKBOARD_PATH.slice(0, -1);
const base = import.meta.env.BASE_URL.replace(/\/$/, "");
export const betaBase = base + "/beta";
const path = typeof window === "undefined" ? "" : window.location.pathname;
const requested = path === betaBase || path.startsWith(betaBase + "/");
export const beta = BETA_ENABLED && requested;
// Keep the subject bound to one document. Every internal router link inherits it. Switching identities or
// returning to the owner always loads a fresh document and a fresh query cache, never a shared session flag.
const preview = beta ? /^\/preview(?:\/([^/]+))?(?=\/|$)/i.exec(path.slice(betaBase.length)) : null;
const login = preview?.[1] ?? "";
// Even a malformed preview URL must reach the preview refusal instead of loading the owner's data.
export const previewId = !preview ? null : /^[1-9]\d*$/.test(login) && Number.isSafeInteger(Number(login)) ? Number(login) : 0;
export const routerBase = beta ? betaBase + (preview?.[0] ?? "") : base;
export const ownerHome = betaBase + "/today";
export const previewHref = (userId: number) => betaBase + "/preview/" + userId + "/today";
export const tabKey = (key: string) => previewId === null ? key : key + ":preview:" + previewId;

export function startEdition() {
  if (previewId !== null) document.documentElement.dataset.wbPreview = "";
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
