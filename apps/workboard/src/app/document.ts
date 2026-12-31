import { WORKBOARD_PATH } from "@agency_hub_core/ui/screens";
import { documentAt } from "@agency_hub_core/shared";

export const PRODUCT_BASE = WORKBOARD_PATH.slice(0, -1);
const base = import.meta.env.BASE_URL.replace(/\/$/, "");

export const { frameDocument, previewId, routerBase } = documentAt(
  base, typeof window === "undefined" ? base : window.location.pathname,
);
export const ownerHome = base + "/today";
export const previewHref = (userId: number) => base + "/preview/" + userId + "/today";
export const tabKey = (key: string) => previewId === null ? key : key + ":preview:" + previewId;

/** Before the first drawing: the site's look (site.css) hangs on this mark, the extension's frames keep the base one. */
export function markDocument() {
  if (previewId !== null) document.documentElement.dataset.wbPreview = "";
  if (!frameDocument) document.documentElement.dataset.wbSite = "";
}
