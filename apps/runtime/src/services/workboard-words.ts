import type { WbKindName } from "@agency_hub_core/shared";

import type { WB_DAY_KIND } from "../workboard/days.ts";

/** The journal's name for what is no kind's: a trigger or a right that is not as the migrations made it. */
export const WB_CATALOG = "catalog";

const WORDS: Readonly<Record<string, string>> = {
  page: "страницы", person: "люди", team: "команды", work: "часы работы", sale: "продажи", shift: "смены", shiftQuality: "качество смен", shiftLive: "«Моя смена»",
  dayPage: "день страницы", report: "отчёты смен", reportNote: "замечания к отчётам",
  custom: "кастомы", customBoard: "доска кастомов", customDetail: "карточки кастомов", finding: "находки кастомов",
  pot: "общаки", matter: "дела", matterCheck: "проверка дел", waitingOrders: "кастомы к выдаче", question: "вопросы", heldSend: "зависшие отправки", moneyTask: "денежные вопросы",
  ledgerPay: "выплаты ledger", ledgerReport: "отчёты ledger", ledgerQuestion: "вопросы ledger", guide: "план недели",
  sourceHealth: "сбор страниц", presence: "кто онлайн", burst: "массовые рассылки", pulse: "«Реактивация»", pulsePage: "«Реактивация», итоги страниц",
  sourceFan: "фаны источников", source: "источники", sourceView: "пометки в источниках", sourceSync: "свежесть источников", sourceTexts: "рассылки источников",
  [WB_CATALOG]: "метки таблиц", day: "продажи по дням",
} satisfies Record<WbKindName | typeof WB_CATALOG | typeof WB_DAY_KIND, string>;

/** What of Workboard a kind of its rows holds, for the owner; a name it does not know stays as it is. */
export const workboardKindWord = (kind: string): string => WORDS[kind] ?? kind;
