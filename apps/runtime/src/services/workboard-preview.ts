import type { KernelOperationKey } from "@agency_hub_core/contracts";
import { activeHumanLoginNames, listPeopleCatalogUsers } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { principalOfLogin, requireLiveOwner, requireSessionUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { ForbiddenError } from "./errors.ts";
import { realmOf } from "./sandbox/realm.ts";

/**
 * A preview lives for one read. New routes are closed by default, even GETs: a read of a report or the inbox normally
 * advances state. Those handlers observe the preview marker. Login, devices, hand-offs and every write stay out.
 * Page, team, person and money grants are checked again by the ordinary policies and handlers as the selected chatter.
 */
const reads: ReadonlySet<string> = new Set([
  "me", "accountStart", "workboardNav", "workboardLive", "workboardToday", "accountHomePreferences", "mattersWaiting", "mattersList", "accountPay", "accountPots",
  "accountShifts", "accountShiftJournal", "accountCurrentShift", "accountShiftLive", "accountShiftNumbers",
  "shiftReport", "shiftReportsList", "shiftReportCurrent", "shiftReportLive", "shiftReportClaimable", "shiftReportNotes", "saleChain",
  "customOrdersBoard", "customOrdersDone", "customOrder", "customOrderTakers", "customFindingsList",
  "learnPage", "learnPages", "pages", "teamPeople", "teamRoles", "teamQuestions", "teamSwaps", "teamNewcomers",
  "teamAuthorship", "teamChatterNumbers", "teamChatterStats", "teamPeopleSummary", "teamPersonShifts",
  "teamEmptyHours", "teamGreetings", "teamSalesList", "teamSalesPpv", "teamSalesReplies", "teamShifts",
  "teamShiftSales", "teamShiftReports", "teamShiftReview", "teamShiftReviewSummary", "teamShiftReviewChat", "reviewNotes", "teamWinBackApproaches", "teamWinBackResults",
  "fanPages", "fanPulsePages", "fanPulseList", "fanPulsePreviews", "fanPulseHistory", "fanSources", "fanSourceList", "fanSourceHistory",
  "pageFanCard", "pageFanDetail", "pageFanProfile", "pageFanProfileVersion", "pageFanProfileVersions",
  "pageFanTransactions", "pageFanWorkedWith", "crossPageFanDetail", "crossPageFanTransactions", "pageConversationPreview",
  "pageDeletedFans", "pageFollowers", "pageSubscribers", "pageSpenderAutoListDetail", "pageSpenderAutoLists",
  "spenders", "spenderDetail", "spenderSeries",
] satisfies KernelOperationKey[]);

/** The reads whose question is in the body: a batch of fan ids (the payer table), the words looked for in a shift's messages. */
const bodyReads: ReadonlySet<string> = new Set(["spenderBatch", "teamShiftReviewSearch"] satisfies KernelOperationKey[]);

export const PREVIEW_HEADER = "x-workboard-preview";

export function previewLoginId(method: string, operation: string, header: unknown, authorization: unknown): number {
  const allowed = (method === "GET" && reads.has(operation)) || (method === "POST" && bodyReads.has(operation));
  if (!allowed || authorization !== undefined
    || typeof header !== "string" || !/^[1-9]\d*$/.test(header) || !Number.isSafeInteger(Number(header))) {
    throw new ForbiddenError("Workboard preview requires an approved read and an owner session");
  }
  return Number(header);
}

export async function previewPrincipal(app: AppContext, owner: AuthPrincipal, userId: number): Promise<HumanAuthPrincipal> {
  requireLiveOwner(owner);
  requireSessionUser(owner);
  const [target, names] = await Promise.all([
    principalOfLogin(app, userId, { requireActivated: true }),
    activeHumanLoginNames(app.db, [userId], "live"),
  ]);
  if (!target || target.user.role !== "chatter" || realmOf(target) !== "live" || !names.has(userId)) {
    throw new ForbiddenError("Workboard preview is unavailable");
  }
  // No session creation, cookie replacement, change to the cached owner or reuse of the owner's grants.
  return { ...target, previewOwnerId: owner.user.id, authSessionId: owner.authSessionId };
}

export async function previewChatters(app: Pick<AppContext, "db">) {
  const users = (await listPeopleCatalogUsers(app.db, "live"))
    .filter((user) => user.role === "chatter" && user.hasPassword && !user.disabledAt && !user.deletedAt);
  const names = await activeHumanLoginNames(app.db, users.map((user) => user.id), "live");
  const chatters = users.flatMap(({ id, username, pageLabels }) => {
    const name = names.get(id);
    return name === undefined ? [] : [{ id, username, name, pages: pageLabels }];
  });
  return { chatters: chatters.sort((a, b) => a.name.localeCompare(b.name, "ru") || a.username.localeCompare(b.username)) };
}
