import { demoError, queryNumber, queryString, type DemoHandlers, type DemoReply, type DemoRequest } from "../core.ts";
import type { DemoPage } from "../world.ts";
import { ofPageById } from "./publish-of-common.ts";
import {
  exportInventory,
  exportRows,
  findExportJob,
  findIntent,
  ofLinks,
  ofapiExportJobs,
  ofapiIntents,
  ofapiMedia,
  profileVisitors,
} from "./publish-of-ofapi.ts";
import { ofapiVaultLists } from "./publish-of-vault-lists.ts";

/** Demo answers of this area's screens (see demo/core.ts): OnlyFans through
 *  the vendor (links, media, exports, actions). */

/** The OnlyFans page of `?pageId=`, or the 404 a page without a vendor account answers. */
function mappedPage(request: DemoRequest): DemoPage | DemoReply {
  return ofPageById(queryNumber(request, "pageId", 0)) ?? demoError(404, "Not Found", "Mapped page not found");
}

function isPage(value: DemoPage | DemoReply): value is DemoPage {
  return "label" in value;
}

export const publishOfHandlers: DemoHandlers = {
  ofLinksGet: (request) => {
    const raw = queryString(request, "pageId");
    if (raw === undefined) return ofLinks(request.now, undefined);
    const page = ofPageById(Number(raw));
    if (!page) return demoError(404, "Not Found", "OnlyFans page not found");
    return ofLinks(request.now, page.id);
  },

  ofapiMediaGet: (request) => {
    const page = mappedPage(request);
    if (!isPage(page)) return page;
    const offset = Math.max(0, queryNumber(request, "offset", 0));
    const limit = Math.min(100, Math.max(1, queryNumber(request, "limit", 50)));
    return ofapiMedia(request.now, page, offset, limit);
  },

  ofapiVaultListsGet: (request) => {
    const page = mappedPage(request);
    if (!isPage(page)) return page;
    return ofapiVaultLists(request.now, page);
  },

  ofapiTypedExportList: (request) => {
    const page = mappedPage(request);
    if (!isPage(page)) return page;
    return { jobs: ofapiExportJobs(request.now, page) };
  },

  ofapiTypedExportRows: (request) => {
    const found = findExportJob(request.now, request.params.jobId ?? "");
    if (!found) return demoError(404, "Not Found", "Export job not found");
    const offset = Math.max(0, queryNumber(request, "offset", 0));
    const limit = Math.min(100, Math.max(1, queryNumber(request, "limit", 100)));
    return {
      pageId: found.page.id,
      profile: found.job.profile,
      coverage: "item_presence" as const,
      rows: exportRows(request.now, found.page, found.job, offset, limit),
    };
  },

  ofapiProfileVisitorsGet: (request) => {
    const page = mappedPage(request);
    if (!isPage(page)) return page;
    const from = queryString(request, "from") ?? "";
    const to = queryString(request, "to") ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      return demoError(400, "Bad Request", "from and to must be ISO dates, from ≤ to");
    }
    const source = queryString(request, "source") === "rest" ? "rest" : "export";
    return profileVisitors(request.now, page, from, to, source);
  },

  ofapiExportInventoryGet: (request) => exportInventory(request.now),

  ofapiActionList: (request) => {
    const page = mappedPage(request);
    if (!isPage(page)) return page;
    return { intents: ofapiIntents(request.now, page) };
  },

  ofapiActionGet: (request) => findIntent(request.now, request.params.id ?? "") ?? demoError(404, "Not Found", "Action not found"),
};
