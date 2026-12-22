import { WORKBOARD_PATH } from "@agency_hub_core/ui/screens";
import { editionAt } from "./editionPath.js";

export const PRODUCT_BASE = WORKBOARD_PATH.slice(0, -1);
const base = import.meta.env.BASE_URL.replace(/\/$/, "");

export const { studio, frameDocument, previewId, routerBase } = editionAt(
  base, typeof window === "undefined" ? base : window.location.pathname,
);
export const ownerHome = base + "/today";
export const previewHref = (userId: number) => base + "/preview/" + userId + "/today";
export const tabKey = (key: string) => previewId === null ? key : key + ":preview:" + previewId;

export function startEdition() {
  if (previewId !== null) document.documentElement.dataset.wbPreview = "";
  if (studio) document.documentElement.dataset.wbEdition = "studio";
}

export function switchHref(location: { pathname: string; search: string; hash: string }, hasSources: boolean) {
  const { pathname, search, hash } = location;
  const target = studio ? base + "/classic" : base;
  if (pathname.replace(/\/$/, "") === "/reactivation") {
    if (studio && !hasSources) return target + "/today";
    const params = new URLSearchParams(search);
    if (studio) {
      if (!params.has("source") && params.get("mode") !== "sources") params.delete("member");
      for (const key of ["mode", "pulseModel", "pulsePage", "queue"]) params.delete(key);
    } else {
      params.set("mode", "sources");
    }
    return target + pathname + (params.size ? "?" + params.toString() : "") + hash;
  }
  return target + pathname + search + hash;
}
