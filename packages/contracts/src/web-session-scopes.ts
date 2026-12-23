import type { KernelOperationKey } from "./sdk-runtime.ts";

/**
 * The NARROW web session (ecosystem plan §3.2 p.4): the one the chat extension
 * opens in the browser from its device token, without a password
 * (`authWebLink` → `authSsoAccept`). Its row carries the device token it lives
 * by (`auth_sessions.narrow_device_token_id`); it stops signing in the moment
 * that token is revoked or expires.
 *
 * It opens only the team's place: the API server refuses every route outside
 * this list with a reason-less 403, whatever the person's role — an owner's
 * device included — and `requireDashboardUser` refuses it, so no owner or team
 * route, stream, export, screen or document opens with it. Routes that take no
 * principal (`public`, `hmac`) are not subject to it: sign-out works.
 *
 * The list is what the chatter's part of Workboard reads and does (`apps/workboard`:
 * «Мои смены» and a shift's report, «Кастомы», «Начало»): every operation a
 * screen of the chatter's menu or name menu calls is either here or on
 * NARROW_WEB_SESSION_PASSWORD_ONLY below, and the screen says so — the test
 * `tests/narrow-session-screens.test.ts` walks the screens' code and fails on
 * anything else. Never on it: a route of the account's credentials (devices,
 * password), where a person is paid, any owner or team-lead route, the
 * hand-off's own mint (a narrow session never travels to another name).
 * A read on it that could carry where a person is paid leaves it out for a
 * narrow session (the hand-off's integration test walks every read of the
 * list for it). Services read a narrow session as a chatter whatever the role.
 */
export const NARROW_WEB_SESSION_OPERATIONS = [
  "me",
  "accountChatterStats",
  // «Мои смены»: the person's own shift numbers and the team's average (package N).
  "accountShiftNumbers",
  // «Моя смена» live (PR-H5): the person's own shift going on, five numbers; a narrow session gets the counts, no fans.
  "accountShiftLive",
  "accountReports",
  // «Ждут вас» of a chatter (products package W: a menu item of their own): a narrow session reads as a chatter (their
  // own, never money), the list and its groups' count.
  "mattersList",
  "mattersWaiting",
  // «Сегодня» and «Мои смены» (products package W): the person's shifts with their reports, paired on the server; the
  // previous shift's comment and the customs to give (the team part is never a narrow session's).
  "accountShifts",
  // The same rows as «Мои смены» and «Сегодня» read them (without the statistics' comparisons), and the shift going on.
  "accountShiftJournal",
  "accountCurrentShift",
  "workboardToday",
  // Workboard's menu in one read (nothing of the fans' screens, which need the password) and the live door: topics only.
  "workboardNav",
  "workboardLive",
  // Display choices only, scoped to this login. The weekly goal has no effect on pay.
  "accountHomePreferences",
  "accountHomePreferencesSet",
  // Отчёт смены (ecosystem package F): the shift screen the extension opens, «Сдать смену» on it.
  "shiftReport",
  "shiftReportsList",
  "shiftReportClaimable",
  "shiftReportLineSet",
  "shiftReportReportSale",
  "shiftReportCommentSet",
  "shiftReportOffPlatformAdd",
  "shiftReportOffPlatformWithdraw",
  "shiftReportSubmit",
  // The «Отчёт» board (package R): the same board in a Workboard tab, by the session.
  "shiftReportCurrent",
  "shiftReportLive",
  "shiftReportConfirm",
  "shiftReportReopen",
  "shiftReportReopenCancel",
  "shiftReportResend",
  "shiftReportAsk",
  "shiftReportAskWithdraw",
  "shiftReportProposalAnswer",
  "shiftReportSightingAdd",
  "shiftReportPostCopied",
  // The sale game (PR-H2): a move of one's own share, its «Отменить», «Спор» on a sale.
  "shiftReportMove",
  "shiftReportMoveWithdraw",
  "shiftReportDispute",
  "shiftReportAppeal",
  // Заявки (ecosystem package G): the other side answers a claim on their shift report.
  "saleClaimAnswer",
  // Цепочка продажи (package T): from a sale of the shift screen, whose it is down to its payout, as the person may see it.
  "saleChain",
  // «Мои деньги» on «Мои смены» (ecosystem package H1): the person's own sums, behind their switch.
  "accountPay",
  // «Из общака» on «Сегодня»: the person's own share of the pots (base, never pay), for every person, no switch.
  "accountPots",
  // «Мои смены»: what stands between the person's own shifts and their reports; a narrow session reads as a chatter.
  "shiftReportNotes",
  // «Кастомы» (package I): the board, an order and the steps a chatter takes on their pages' orders (the lead all of
  // them); «Ждут вас» of the extension leads to an order page.
  "customOrdersBoard",
  "customOrder",
  "customOrderCreate",
  "customOrderAct",
  "customSaleDismiss",
  // The facts screen's blocks (customs facts spec §13), read: the given and the closed, the findings the person resolves
  // (resolving one needs the password, below), what the system and the agents changed by themselves and its undo.
  "customOrdersDone",
  "customFindingsList",
  "customOrderChanges",
  // «Принял»: the page's chatters a taker is chosen among.
  "customOrderTakers",
  // The page filter of «Кастомы»: the pages the person reaches.
  "pages",
  // «Начало» (package J): a newcomer's way, read. Of where payouts go it carries only whether it is written and when:
  // Hub leaves the text out for a narrow session (`ownPayoutDetailsSchema`), and nothing is written from here.
  "accountStart",
  // «Команда» (products package T): the team reads a chatter may, cut to their teams on the server (services/teams.ts).
  // Reads only: granting team records and a lead's notes and decisions need the password.
  "teamPeople",
  "teamShifts",
  "teamShiftSales",
  // «Команда»'s list and a card's «Работа»: the same window, read once, cut by person on the server.
  "teamPersonShifts",
  "teamPeopleSummary",
  // «Смены → Отчёты»: the reports of the teams' shifts, each cut to the reader's pages on the server.
  "teamShiftReports",
  "teamChatterStats",
  "teamChatterNumbers",
  "teamAuthorship",
  "teamSalesPpv",
  "teamSalesReplies",
  // «Продажи → Список продаж»: the team's sales, whose and why; the chain decides itself what it shows.
  "teamSalesList",
  // Questions to whoever decides (products plan §4.6): the extension's fan panel asks and reads through these two.
  "teamQuestions",
  "teamQuestionAsk",
  // «График»'s swaps (products package W): a chatter reads the team's; taking one back is a decision (password).
  "teamSwaps",
  "teamQuestionClose",
  // «Обучение» (products plan §2.3): the approved pages, read.
  "learnPages",
  "learnPage",
  "teamEmptyHours",
  "teamGreetings",
  "teamWinBackResults",
  "teamShiftReview",
  "teamShiftReviewSummary",
  "teamShiftReviewChat",
  "teamShiftReviewSearch",
  "reviewNotes",
  // «Фаны» (products package M): the fans of the pages of the person's teams, cut on the server (services/fan-reads.ts).
  // Reads only: a fan's note and flags need the password.
  "spenders",
  "spenderDetail",
  "spenderSeries",
  "spenderBatch",
  "pageSpenderAutoLists",
  "pageSpenderAutoListDetail",
  "pageSubscribers",
  "pageFollowers",
  "pageDeletedFans",
  "pageFanCard",
  "pageFanDetail",
  "pageFanProfile",
  "pageFanProfileVersions",
  "pageFanProfileVersion",
  "pageFanTransactions",
  "pageFanWorkedWith",
  "crossPageFanDetail",
  "crossPageFanTransactions",
  "pageConversationPreview",
  "fanPages",
] as const satisfies readonly KernelOperationKey[];

/**
 * What a screen of the chatter's part calls and a narrow session must NOT do:
 * a change that needs the person's password behind it. The screen shows the
 * person the way in instead (Workboard's `PasswordWayIn`: «чтобы изменить,
 * войдите на сайте с паролем»), never an error. Not one of these is on the
 * list above.
 */
export const NARROW_WEB_SESSION_PASSWORD_ONLY = [
  // «Начало»: where a person is paid does not change from a session that needed no password.
  "accountPayoutDetailsSet",
  // «Аккаунт и устройства»: the account's devices, password and AI spend.
  "authListDevices",
  "authRevokeDevice",
  "authRevokeAllDevices",
  "authChangePassword",
  "authMyUsage",
  // «Разбор смены»: a lead's note to the chatter (products package T).
  "reviewNoteAdd",
  // «Подмена»: taking an approved swap back is the decider's decision (products package W).
  "teamSwapRevoke",
  // «Фаны» (products package M): a note on a fan's card.
  "createFanNote",
  // The source board, including its conversations and each reader's private lists, needs a full session.
  "fanPulsePages",
  "fanPulseList",
  "fanPulsePreviews",
  "fanPulseHistory",
  "fanPulseDate",
  "fanSources",
  "fanSourceList",
  "fanSourceHistory",
  "fanSourceHold",
  "fanSourceSaveView",
  // A question's answer is a decision (products plan §4.6).
  "teamQuestionAnswer",
  // «Обучение»: the owner's approval of a page for the team.
  "learnPageApprove",
  // «Кастомы»: a custom with no order recorded, linked or dismissed is the check leader's decision (customs facts spec §8).
  "customFindingAct",
] as const satisfies readonly KernelOperationKey[];

/** Whether a narrow web session may call the route with this key. */
export function narrowWebSessionAllows(operationKey: string): boolean {
  return (NARROW_WEB_SESSION_OPERATIONS as readonly string[]).includes(operationKey);
}
