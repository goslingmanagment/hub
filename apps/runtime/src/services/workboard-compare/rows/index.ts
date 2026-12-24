import { accountCurrentShiftCheck } from "./accountCurrentShift.ts";
import { accountPotsCheck } from "./accountPots.ts";
import { accountPayCheck } from "./accountPay.ts";
import { accountReportsCheck } from "./accountReports.ts";
import { accountShiftLiveCheck } from "./accountShiftLive.ts";
import { accountShiftJournalCheck } from "./accountShiftJournal.ts";
import { accountShiftNumbersCheck } from "./accountShiftNumbers.ts";
import { accountStartCheck } from "./accountStart.ts";
import type { AnyRowsCheck } from "./check.ts";
import { clientSendCustodyListCheck } from "./clientSendCustodyList.ts";
import { fanPulseListCheck } from "./fanPulseList.ts";
import { fanPulsePagesCheck } from "./fanPulsePages.ts";
import { fanPulsePreviewsCheck } from "./fanPulsePreviews.ts";
import { mattersListCheck } from "./mattersList.ts";
import { mattersWaitingCheck } from "./mattersWaiting.ts";
import { offPlatformPendingCheck } from "./offPlatformPending.ts";
import { customFindingsListCheck } from "./customFindingsList.ts";
import { customOrderCheck } from "./customOrder.ts";
import { customOrdersBoardCheck } from "./customOrdersBoard.ts";
import { customOrdersDoneCheck } from "./customOrdersDone.ts";
import { fanSourceListCheck } from "./fanSourceList.ts";
import { fanSourcesCheck } from "./fanSources.ts";
import { pagesCheck } from "./pages.ts";
import { potDetailCheck } from "./potDetail.ts";
import { potsListCheck } from "./potsList.ts";
import { reversalDeductionsQueueCheck } from "./reversalDeductionsQueue.ts";
import { saleDecisionsUnlinkedCheck } from "./saleDecisionsUnlinked.ts";
import { saleNobodyCheck } from "./saleNobody.ts";
import { teamLedgerPayoutsCheck } from "./teamLedgerPayouts.ts";
import { teamLedgerQuestionsCheck } from "./teamLedgerQuestions.ts";
import { teamLedgerReportsCheck } from "./teamLedgerReports.ts";
import { teamNewcomersCheck } from "./teamNewcomers.ts";
import { teamChatterNumbersCheck } from "./teamChatterNumbers.ts";
import { shiftReportCheck } from "./shiftReport.ts";
import { shiftReportCurrentCheck } from "./shiftReportCurrent.ts";
import { shiftReportNotesCheck } from "./shiftReportNotes.ts";
import { shiftReportsListCheck } from "./shiftReportsList.ts";
import { teamPeopleCheck } from "./teamPeople.ts";
import { teamPeopleSummaryCheck } from "./teamPeopleSummary.ts";
import { teamQuestionsCheck } from "./teamQuestions.ts";
import { teamRolesCheck } from "./teamRoles.ts";
import { teamShiftReportsCheck } from "./teamShiftReports.ts";
import { teamShiftSalesCheck } from "./teamShiftSales.ts";
import { teamShiftsCheck } from "./teamShifts.ts";
import { teamSwapsCheck } from "./teamSwaps.ts";
import { workCheck } from "./work.ts";
import { workboardNavCheck } from "./workboardNav.ts";
import { workboardTodayCheck } from "./workboardToday.ts";

/** One for every builder: a read of Workboard answered from the rows with no check here is not served. */
export const ROWS_CHECKS: readonly AnyRowsCheck[] = [
  accountCurrentShiftCheck,
  accountPotsCheck,
  accountPayCheck,
  accountReportsCheck,
  accountShiftLiveCheck,
  accountShiftJournalCheck,
  accountShiftNumbersCheck,
  accountStartCheck,
  clientSendCustodyListCheck,
  fanPulseListCheck,
  fanPulsePagesCheck,
  fanPulsePreviewsCheck,
  mattersListCheck,
  mattersWaitingCheck,
  offPlatformPendingCheck,
  customFindingsListCheck,
  customOrderCheck,
  customOrdersBoardCheck,
  customOrdersDoneCheck,
  fanSourceListCheck,
  fanSourcesCheck,
  pagesCheck,
  potDetailCheck,
  potsListCheck,
  reversalDeductionsQueueCheck,
  saleDecisionsUnlinkedCheck,
  saleNobodyCheck,
  teamLedgerPayoutsCheck,
  teamLedgerQuestionsCheck,
  teamLedgerReportsCheck,
  teamNewcomersCheck,
  teamChatterNumbersCheck,
  shiftReportCheck,
  shiftReportCurrentCheck,
  shiftReportNotesCheck,
  shiftReportsListCheck,
  teamPeopleCheck,
  teamPeopleSummaryCheck,
  teamQuestionsCheck,
  teamRolesCheck,
  teamShiftReportsCheck,
  teamShiftSalesCheck,
  teamShiftsCheck,
  teamSwapsCheck,
  workCheck,
  workboardNavCheck,
  workboardTodayCheck,
];
