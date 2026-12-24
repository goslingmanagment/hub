import type { DemoHandlers } from "../core.ts";
import { accountHandlers } from "./account.ts";
import { costsAttentionHandlers } from "./costs-attention.ts";
import { askHandlers } from "./asks.ts";
import { learnHandlers } from "./learn.ts";
import { mattersHandlers } from "./matters.ts";
import { moneyHandlers } from "./money.ts";
import { pageHandlers } from "./page.ts";
import { pageManageHandlers } from "./page-manage.ts";
import { peopleHandlers } from "./people.ts";
import { personStartHandlers } from "./person-start.ts";
import { potsHandlers } from "./pots.ts";
import { publishOfHandlers } from "./publish-of.ts";
import { reversalDeductionsHandlers } from "./reversal-deductions.ts";
import { settingsHandlers } from "./settings.ts";
import { forbiddenWordHandlers } from "./settings-forbidden-words.ts";
import { saleChainHandlers } from "./sale-chain.ts";
import { saleClaimHandlers } from "./sale-claims.ts";
import { shiftReportBoardHandlers } from "./shift-report-board.ts";
import { shiftReportHandlers } from "./shift-reports.ts";
import { shiftReportNoteHandlers } from "./shift-report-notes.ts";
import { shellHandlers } from "./shell.ts";
import { systemHandlers } from "./system.ts";
import { teamHandlers } from "./team.ts";
import { teamsHandlers } from "./teams.ts";
import { todayHandlers } from "./today.ts";
import { historyWithNewLinks, trafficLinkFansHandlers } from "./traffic-link-fans.ts";
import { trafficSourcesHandlers } from "./traffic-sources.ts";
import { moneyMonthHandlers } from "./money-month.ts";
import { teamLedgerHandlers } from "./team-ledger.ts";
import { teamQuestionsHandlers } from "./team-questions.ts";
import { teamReportsHandlers } from "./team-reports.ts";
import { teamShiftReportHandlers } from "./team-shift-reports.ts";
import { wbSalesHandlers } from "./wb-sales.ts";
import { wbAdminHandlers, wbHeldHandlers } from "./wb-admin.ts";
import { wbCustomsHandlers } from "./wb-customs.ts";
import { workboardLiveHandlers } from "./workboard-live.ts";
import { workboardRowsHandlers } from "./workboard-rows.ts";

const AREAS: Readonly<Record<string, DemoHandlers>> = {
  shell: shellHandlers,
  money: moneyHandlers,
  page: pageHandlers,
  // «Что продаёт»: the owner's list of win-back approaches, kept in memory with its write (wb-sales.ts).
  // Выплаты from the agency ledger: the owner's, read by Hub (team-ledger.ts), and every chatter's reports (team-reports.ts);
  // Решения' questions «whose is this sale» the agent keeps in the ledger (team-questions.ts).
  team: { ...teamHandlers, ...wbSalesHandlers, ...teamLedgerHandlers, ...teamReportsHandlers, ...teamQuestionsHandlers, ...moneyMonthHandlers },
  account: accountHandlers,
  "publish-of": publishOfHandlers,
  // Workboard «Решения» and «Доступ»: Fansly held sends over the console's queue, and the access writes (wb-admin.ts).
  "costs-attention": { ...costsAttentionHandlers, ...wbHeldHandlers },
  "wb-admin": wbAdminHandlers,
  // The people registry: the team's list, the owner's card with pay terms, and its writes (people.ts).
  people: peopleHandlers,
  // «Ждут вас» from matters (packages D and K); `hub-demo-scenario=matters-0|matters-6|matters-40` (matters.ts).
  matters: { ...mattersHandlers, ...reversalDeductionsHandlers },
  // Вопросы тому, кто решает (products plan §4.6).
  asks: askHandlers,
  // «Обучение» (products plan §2.3): the agent's pages and the owner's approval.
  learn: learnHandlers,
  // Workboard «Кастомы»: the board, an order and its steps, kept in memory (wb-customs.ts).
  customs: wbCustomsHandlers,
  // Отчёт смены: the demo chatter's shift rows, drafts and versions, kept in memory with every write (shift-reports.ts).
  "shift-reports": shiftReportHandlers,
  // The «Отчёт» board (package R): one board per scenario of the prototype, stable shift ids, every write played in memory (shift-report-board.ts).
  "shift-report-board": shiftReportBoardHandlers,
  // «Смены → Отчёты»: every shift of the team's journal with its report, the demo chatter's as «Мои» (team-shift-reports.ts).
  "team-shift-reports": teamShiftReportHandlers,
  // «Смены» and «Мои смены»: what stands between a day's shifts and the report it is paid by (shift-report-notes.ts).
  "shift-report-notes": shiftReportNoteHandlers,
  // «Начало»: a newcomer's way to the first shift, by the scenario's stage, and where they are paid (person-start.ts).
  "person-start": personStartHandlers,
  // Workboard «Деньги → Общаки» (H11): pots, preview, distributions and reversals kept in memory (pots.ts).
  pots: potsHandlers,
  // Заявки: claims of a sale, their answers, the owner's disputes and «мимо площадки», kept in memory (sale-claims.ts).
  "sale-claims": saleClaimHandlers,
  // Цепочка продажи: from a line, a dispute or a console row, the sale's chain of money as Hub reads it (sale-chain.ts).
  "sale-chain": saleChainHandlers,
  settings: settingsHandlers,
  // «Стоп-слова» of a model (0461): the dictionary, added and taken out in memory (settings-forbidden-words.ts).
  "forbidden-words": forbiddenWordHandlers,
  // «Управление страницей»: a Fansly page's face, its switches and change sets, every write kept in memory (page-manage.ts).
  "page-manage": pageManageHandlers,
  system: systemHandlers,
  // Teams: the team records and a lead's notes on a shift (teams.ts).
  teams: teamsHandlers,
  // Workboard «Сегодня» and the person's shifts paired with their reports (today.ts).
  today: todayHandlers,
  // Workboard: what changed, asked by every open tab, and the menu in one read (workboard-live.ts).
  "workboard-live": workboardLiveHandlers,
  // The rows Workboard is made of, by the cookie `hub-demo-rows`; else 404 (workboard-rows.ts).
  "workboard-rows": workboardRowsHandlers,
  // Трафик → Источники: the OnlyFans links by source, day by day (traffic-sources.ts).
  "traffic-sources": { ...trafficSourcesHandlers, ofLinksHistoryGet: historyWithNewLinks(trafficSourcesHandlers.ofLinksHistoryGet!) },
  // The page of one link: its fans, its source when it has none, given in memory (traffic-link-fans.ts).
  "traffic-link-fans": trafficLinkFansHandlers,
};

/** Every area's answers in one table. An operation belongs to one area only:
 *  a second definition is a mistake, so loading the demo fails loudly. */
function merge(): DemoHandlers {
  const merged: Record<string, unknown> = {};
  const owner: Record<string, string> = {};
  for (const [area, handlers] of Object.entries(AREAS)) {
    for (const [key, handler] of Object.entries(handlers)) {
      if (owner[key]) throw new Error(`demo: ${key} is defined in both ${owner[key]} and ${area}`);
      owner[key] = area;
      merged[key] = handler;
    }
  }
  return merged as DemoHandlers;
}

export const demoHandlers: DemoHandlers = merge();
export { workboardBeat, workboardListen, workboardSnapshot, workboardWrite } from "./workboard-rows.ts";
