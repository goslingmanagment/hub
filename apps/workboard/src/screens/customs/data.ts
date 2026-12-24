import { useCallback, useRef } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  CustomBoardOrder, CustomFindingActionBody, CustomOrder, CustomOrderActionBody, CustomOrderCreateBody, CustomOrderDetailResponse,
  CustomOrdersBoardResponse, CustomOrderState,
} from "@agency_hub_core/contracts";
import {
  customFindingsListBuilder, customOrderBuilder, customOrdersBoardBuilder, customOrdersDoneBuilder, type WbBuilder,
} from "@agency_hub_core/shared";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { inExtensionFrame, kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { answerTarget, readAhead } from "@/shared/prefetch";
import { holdRows, rowsTab, useAnswer } from "@/shared/rows/useBuilt";

/**
 * Кастомы — the data layer and the words. One read for the board (every live
 * order the viewer sees), one for an order, each made of the rows of this tab
 * where they are served; every step answers the order after it, so the screen
 * shows what Hub holds, never a guess.
 */

const BOARD_KEY = ["customOrders"] as const;
const orderKey = (code: string) => ["customOrder", code] as const;

/**
 * A step's answer, the order after it, kept as the order — but not in the extension's frame: Hub answers the extension's
 * token with the steps the released extension knows (services/custom-orders `answerFor`), so there the answer would take
 * «Не отдан», «На паузу» and the rest off the panel. The frame reads the order again instead (`refreshAfterStep`).
 */
function keepAnswer(qc: QueryClient, detail: CustomOrderDetailResponse) {
  if (!inExtensionFrame()) qc.setQueryData(orderKey(detail.order.code), detail);
}

/** After a step: the board, and in the extension's frame the order too, read whole (the step waits for it). */
function refreshAfterStep(qc: QueryClient, code: string) {
  return Promise.all([
    qc.invalidateQueries({ queryKey: BOARD_KEY }),
    ...(inExtensionFrame() ? [qc.invalidateQueries({ queryKey: orderKey(code) })] : []),
  ]);
}

/**
 * Everything «Кастомы» shows, read again: the board with its blocks and every order read. The extension's frame does it
 * on each open from the launcher (`show`): a custom recorded in the fan panel meanwhile is on the screen at once.
 */
export function useCustomsReread(): () => void {
  const qc = useQueryClient();
  return useCallback(() => {
    rowsTab()?.retry();
    void qc.invalidateQueries({ queryKey: BOARD_KEY });
    void qc.invalidateQueries({ queryKey: ["customOrder"] });
  }, [qc]);
}

const ALL = {};
/** «Закрыты за месяц». */
const MONTH = { days: 30 };

const board: WbBuilder<{ pageLabel?: string }, CustomOrdersBoardResponse | null> = customOrdersBoardBuilder;
const boardQuery = queryOptions({
  queryKey: [...BOARD_KEY, "all"] as const,
  queryFn: ({ signal }) => kernel.customOrdersBoard({ query: {} }, { signal }),
});

export function useCustomBoard() {
  const poll = useLivePollInterval(60_000);
  return useAnswer(board, ALL, { ...boardQuery, refetchInterval: poll });
}

export const customBoardTarget = answerTarget(board, ALL, boardQuery);

const orderQuery = (code: string) => queryOptions({
  queryKey: orderKey(code), queryFn: ({ signal }) => kernel.customOrder({ params: { code } }, { signal }),
});

/** Asked of Hub while `enabled`; what was read stays, so a card that closes does not lose its body on the way. */
export function useCustomOrder(code: string, { enabled = true }: { enabled?: boolean } = {}) {
  const asked = useRef(false);
  if (enabled) asked.current = true;
  return useAnswer(customOrderBuilder, asked.current ? { code } : null, { ...orderQuery(code), enabled });
}

/** Start fetching an order's detail on pointer-down so the card usually opens straight to its body without a skeleton jump. */
export function prefetchCustomOrder(qc: QueryClient, code: string) {
  void readAhead(qc, answerTarget(customOrderBuilder, { code }, { ...orderQuery(code), staleTime: 10_000 }));
}

/** The facts screen's groups: under the board's key, so a step refreshes them too. */
export function useCustomDone(enabled: boolean) {
  const poll = useLivePollInterval(60_000);
  return useAnswer(customOrdersDoneBuilder, enabled ? MONTH : null, {
    queryKey: [...BOARD_KEY, "~done"], queryFn: ({ signal }) => kernel.customOrdersDone({ query: MONTH }, { signal }), refetchInterval: poll,
  });
}

export function useCustomFindings(enabled: boolean) {
  const poll = useLivePollInterval(60_000);
  return useAnswer(customFindingsListBuilder, enabled ? ALL : null, {
    queryKey: [...BOARD_KEY, "~findings"], queryFn: ({ signal }) => kernel.customFindingsList({ signal }), refetchInterval: poll,
  });
}

/**
 * «Принял»: the page's chatters a taker is chosen among, and whom a record names when none is chosen (the sale's one home,
 * else the viewer when a chatter of the page). Read only while a form that asks it is open.
 */
export function useCustomTakers(pageLabel: string | null, transactionRef: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ["customTakers", pageLabel ?? "", transactionRef ?? ""],
    queryFn: ({ signal }) => kernel.customOrderTakers({ query: { pageLabel: pageLabel!, ...(transactionRef === undefined ? {} : { transactionRef }) } }, { signal }),
    enabled: enabled && pageLabel !== null && pageLabel !== "",
    staleTime: 60_000,
  });
}

/** A finding answered: recorded as an order, linked to one, dismissed. A recorded one makes room for its order at once. */
export function useFindingAct() {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (input: { findingId: number; body: CustomFindingActionBody }) =>
      kernel.customFindingAct({ params: { findingId: String(input.findingId) }, body: input.body }),
    onMutate: ({ body }) => (body.action === "record" ? undefined : holdRows("finding")),
    onSettled: (_answer, _error, _input, letGo) => qc.invalidateQueries({ queryKey: BOARD_KEY }).finally(letGo),
  });
}

/**
 * A step of an order named by its code at the call: the order and the board refresh. `onTaken` — Hub has taken the step,
 * said at once: the step itself is over only after `onApplied` (the row's leaving) and the board read again.
 */
export function useAnyCustomStep(onApplied?: (detail: CustomOrderDetailResponse) => Promise<void>) {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (input: { code: string; body: CustomOrderActionBody; onTaken?: (detail: CustomOrderDetailResponse) => void }) =>
      kernel.customOrderAct({ params: { code: input.code }, body: input.body }),
    onMutate: () => holdRows("custom"),
    onSuccess: async (detail: CustomOrderDetailResponse, input) => {
      input.onTaken?.(detail);
      await onApplied?.(detail);
      keepAnswer(qc, detail);
    },
    onSettled: (_detail, _error, input, letGo) => refreshAfterStep(qc, input.code).finally(letGo),
  });
}

/**
 * The board's three numbers (customs facts spec §13), each with its orders: in work (every live order), burning (Hub's
 * `burning` — a given order something still stands against too), shot and not given to the fan yet. «Сегодня →
 * команда» shows the same.
 */
export function boardNumbers(orders: readonly CustomBoardOrder[]) {
  const live = orders.filter((order) => LIVE_STATES.includes(order.state));
  return {
    live,
    burning: orders.filter((order) => order.burning),
    shotNotGiven: live.filter((order) => order.facts.shot.value === "yes" && order.facts.given.value !== "yes"),
  };
}
const LIVE_STATES: readonly CustomOrderState[] = ["recorded", "paid", "checked", "at_model", "partly", "shot", "revision", "refused"];

export function useCustomStep(code: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (body: CustomOrderActionBody) => kernel.customOrderAct({ params: { code }, body }),
    onMutate: () => holdRows("custom"),
    onSuccess: (detail: CustomOrderDetailResponse) => keepAnswer(qc, detail),
    onSettled: (_detail, _error, _body, letGo) => refreshAfterStep(qc, code).finally(letGo),
  });
}

export function useCustomCreate() {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (body: CustomOrderCreateBody) => kernel.customOrderCreate({ body }),
    onSuccess: (detail: CustomOrderDetailResponse) => qc.setQueryData(orderKey(detail.order.code), detail),
    onSettled: () => qc.invalidateQueries({ queryKey: BOARD_KEY }),
  });
}

/**
 * A read of the board refused, in words: a sign-in that is gone (401) or a door that is shut (403) says so, never
 * «Hub не ответил». In the extension's frame a 401 is ChatGoose's sign-in (its token, `signed_out`).
 */
export function readFailure(error: unknown): string {
  const status = hubErrorStatus(error);
  if (status === 401) {
    return inExtensionFrame()
      ? "ChatGoose не вошёл в Hub: войдите в расширении и откройте «Кастомы» снова."
      : "Вход закончился: войдите снова и обновите страницу.";
  }
  if (status === 403) return "С этого входа кастомы не видны.";
  return "Заказы не загрузились: Hub не ответил.";
}

/** A refused step in words: the reason Hub gave, never its English. */
export function stepFailure(error: unknown): string {
  const status = hubErrorStatus(error);
  const reason = (error as { body?: { reason?: unknown } } | null)?.body?.reason;
  if (status === 409 && reason === "not_suggested") return "Этого уже нет среди подсказок: обновите страницу.";
  if (status === 409 && reason === "taken") return "Карточка или продажа уже привязана к другому заказу.";
  if (status === 409 && reason === "fan_unknown") return "Такого фана на этой странице Hub не знает.";
  if (status === 409 && reason === "resolved") return "Эту находку уже разобрали: обновите страницу.";
  if (status === 409 && reason === "unknown_event") return "Этого шага уже нет в истории заказа: обновите страницу.";
  if (status === 409 && reason === "other_page") return "Находка с другой страницы.";
  if (status === 409 && reason === "other_fan") return "Это продажа другого фана: оплатой этого заказа она быть не может.";
  if (status === 409 && reason === "other_model") return "Это продажа другой модели: оплатой этого заказа она быть не может.";
  if (status === 409 && reason === "order_no_fan") return "У заказа не подтверждён фан: продажу не с чем сверить. Сначала подтвердите фана.";
  if (status === 409 && reason === "order_no_page") return "У заказа не определена страница: продажу не с чем сверить.";
  if (status === 409 && reason === "reversed") return "Площадка вернула эту продажу: оплатой она не считается.";
  if (status === 409 && reason === "wrong_kind") return "Эта продажа не может оплатить кастом.";
  if (status === 409 && reason === "mark_changed") return "«Отдан» уже по другому сообщению: обновите страницу.";
  if (status === 409 && reason === "evidence_other_fan") return "Оплата или сообщение заказа — другого фана: сначала уберите их.";
  if (status === 409 && reason === "not_reopenable") return "Эту находку уже разобрал человек: вернуть можно только отклонённую агентом.";
  if (status === 409 && reason === "taker_unknown") return "Этот человек не работает на странице заказа: выберите из списка.";
  if (status === 409) return "Этот шаг сейчас недоступен: заказ уже изменился. Обновите страницу.";
  if (status === 404) return "Заказ не найден.";
  if (status === null || status >= 500) return "Hub не ответил: неизвестно, сохранилось ли.";
  return "Не получилось. Hub вернул ошибку.";
}

/** A part of an order, as the card orders it. */
export type CustomPart = CustomOrder["partsDone"][number];
export const PART_WORDS: Record<CustomPart, string> = { video: "видео", photos: "фото" };
/** «видео», «видео и фото». */
export const partsWords = (parts: readonly CustomPart[]) => parts.map((part) => PART_WORDS[part]).join(" и ");

/** The fan as the board names him: his name, or what the card says while he is not confirmed. */
export function fanWords(order: Pick<CustomBoardOrder, "fan" | "buyer" | "fanErased">): { name: string; confirmed: boolean } {
  if (order.fanErased) return { name: "фан стёрт", confirmed: true };
  if (order.fan) return { name: order.fan.displayName ?? order.fan.username ?? `фан ·${order.fan.fanRef.slice(-4)}`, confirmed: true };
  return { name: order.buyer ?? "покупатель не назван", confirmed: false };
}

export const EVENT_WORDS: Record<string, string> = {
  "custom_order.recorded": "Записан",
  "custom_order.payment": "Оплата привязана",
  "custom_order.payment_removed": "Оплата убрана",
  "custom_order.checked": "Проверен",
  "custom_order.at_model": "Передан модели",
  "custom_order.partly": "Сдан частично",
  "custom_order.delivery": "Модель сдала",
  "custom_order.shot": "Снят",
  "custom_order.revision": "Правка",
  "custom_order.revision_done": "Правка исправлена",
  "custom_order.refused": "Отказ модели",
  "custom_order.given": "Отдан фану",
  "custom_order.closed": "Закрыт",
  "custom_order.cancelled": "Отменён",
  "custom_order.edited": "Карточка изменена",
  "custom_order.deadline": "Срок изменён",
  "custom_order.fan_confirmed": "Фан подтверждён",
  "custom_order.card": "Привязана карточка из Telegram",
  "custom_order.message": "Сообщение в группе модели",
  "custom_order.retracted": "Сдача отозвана",
  "custom_order.settled": "Шаг пересчитан по сообщениям",
  "custom_order.ungiven": "«Отдан» отменён",
  "custom_order.hold": "На паузе",
  "custom_order.unhold": "Снят с паузы",
  "custom_order.issue": "Источники расходятся",
  "custom_order.issue_cleared": "Расхождение снято",
  "custom_order.paid_word": "Слово владельца об оплате",
  "custom_order.fan_asked": "Фан спросил, где заказ",
  "custom_order.fan_asked_cleared": "Фану ответили",
  "custom_order.sent": "Отправлен фану, не открыт",
  "custom_order.accepted_by": "Указан принявший",
};

/** Where a taker came from (`custom_order.accepted_by`), in words. */
const TAKER_SOURCE_WORDS: Record<string, string> = {
  manual: "вручную", agent: "со слов агента", card: "по автору карточки", sale: "по продаже", backfill: "при переносе",
};

/** A step of an order's history in words: the event's word, or what its changes make of it (an import, a mark taken off). */
export function eventWords(item: { event: string; changes: Record<string, unknown> }): string {
  if (item.event === "custom_order.recorded" && item.changes.origin === "import") return "Перенесён из старых карточек";
  if (item.event === "custom_order.sent" && item.changes.cleared === true) return "Отметка «отправлен» снята";
  if (item.event === "custom_order.accepted_by") {
    const name = typeof item.changes.name === "string" ? item.changes.name : null;
    const source = typeof item.changes.source === "string" ? TAKER_SOURCE_WORDS[item.changes.source] : undefined;
    return `${name === null ? "Принявший убран" : `Принял: ${name}`}${source ? ` (${source})` : ""}`;
  }
  return EVENT_WORDS[item.event] ?? item.event;
}

export const DOOR_WORDS: Record<string, string> = {
  extension: "в расширении",
  workboard: "в Workboard",
  contentops: "в ContentOps",
  api: "через агента",
  telegram: "в Telegram",
  system: "сам Hub",
};

export const PAYMENT_KIND_WORDS: Record<string, string> = {
  tip: "Чаевые",
  subscription: "Подписка",
  message_purchase: "Покупка в чате",
  post_purchase: "Покупка поста",
};

/** A Telegram reference as a link people open: `tg:<chat>/<topic>/<msg>` → `https://t.me/c/<chat>/<topic>/<msg>`. */
export function telegramHref(ref: string): string {
  const path = ref.replace(/^tg:/u, "");
  return /^\d/u.test(path) ? `https://t.me/c/${path}` : `https://t.me/${path}`;
}
