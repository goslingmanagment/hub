import { useState } from "react";
import type { CustomOrderActionBody, CustomOrderDetailResponse } from "@agency_hub_core/contracts";
import { Button, TextInput, toast } from "@agency_hub_core/ui";
import { addDays } from "@agency_hub_core/look/moscow";
import { kernel } from "@/shared/hub";
import { stepFailure, useAnyCustomStep } from "./data";
import { fanName, shortDay, todayOf, weekDay, type FactsOrder } from "./facts-words";

type QuickStep = Extract<CustomOrderActionBody, { action: "deadline" | "given" }>;

function reverse(order: FactsOrder, result: CustomOrderDetailResponse, body: QuickStep): CustomOrderActionBody | null {
  const { actions, history } = result;
  const event = history.findLast((item) => item.event === `custom_order.${body.action}`);
  if (!event || !["workboard", "extension"].includes(event.door) || result.order.version <= order.version) return null;
  if (body.action === "given" && actions.includes("ungive")) {
    const ref = result.order.givenMessageRef;
    return { action: "ungive", undoOf: event.id, ...(ref ? { messageRef: ref } : {}) };
  }
  // The manual deadline action cannot restore a system-estimated date as an estimate.
  if (body.action === "deadline" && actions.includes("deadline") && !order.deadlineDefault) {
    return { action: "deadline", deadlineOn: order.deadlineOn, undoOf: event.id };
  }
  return null;
}

/**
 * One request per gesture. Only offer a shortcut back while the very same change still stands. What was done, with that
 * shortcut, is said as soon as Hub has taken it; `apply` answers once the board is read again.
 */
export function useQuickStep(onApplied?: (detail: CustomOrderDetailResponse) => Promise<void>) {
  const { mutateAsync } = useAnyCustomStep(onApplied);
  const takeBack = async (code: string, version: number, undo: CustomOrderActionBody) => {
    try {
      const latest = await kernel.customOrder({ params: { code } });
      if (latest.order.version !== version || !latest.actions.includes(undo.action)) {
        toast.error(`${code} уже изменился. Проверьте историю заказа.`);
        return;
      }
      await mutateAsync({ code, body: undo, onTaken: () => toast.success(`${code} · изменение отменено`) });
    } catch (error) {
      toast.error(stepFailure(error));
    }
  };
  const taken = (order: FactsOrder, body: QuickStep, result: CustomOrderDetailResponse) => {
    const undo = reverse(order, result, body);
    const what = body.action === "given" ? "отдан фану" : body.deadlineOn ? `срок до ${shortDay(body.deadlineOn)}` : "срок убран";
    toast.success(`${fanName(order)} · ${what}`, {
      duration: 7000,
      ...(undo && { action: {
        label: <span className="cf-return">Вернуть</span>,
        onClick: () => takeBack(order.code, result.order.version, undo),
      } }),
    });
  };
  const apply = async (order: FactsOrder, body: QuickStep) => {
    const { code } = order;
    try {
      const current = await kernel.customOrder({ params: { code } });
      if (current.order.version !== order.version || !current.actions.includes(body.action)) {
        toast.error("Заказ изменился или шаг недоступен. Обновите доску.");
        return false;
      }
      await mutateAsync({ code, body, onTaken: (result) => taken(order, body, result) });
      return true;
    } catch (error) {
      toast.error(stepFailure(error));
      return false;
    }
  };
  return { apply };
}

export function DeadlineForm({ detail, onClose }: { detail: CustomOrderDetailResponse; onClose: () => void }) {
  const { order } = detail;
  const today = todayOf(detail.serverNow);
  const base = order.deadlineOn && order.deadlineOn > today ? order.deadlineOn : today;
  const [day, setDay] = useState(addDays(base, 1));
  const [busy, setBusy] = useState(false);
  const step = useQuickStep();
  const save = async (deadlineOn: string | null) => {
    if (busy) return;
    setBusy(true);
    if (await step.apply(order, { action: "deadline", deadlineOn })) onClose();
    setBusy(false);
  };
  return (
    <form className="cf-sub" onSubmit={(event) => { event.preventDefault(); void save(day); }}>
      {[1, 3, 7].map((days) => {
        const date = addDays(base, days);
        return <Button key={days} size="sm" disabled={busy} onClick={() => void save(date)}>{weekDay(date)}</Button>;
      })}
      <TextInput aria-label="Другой день по Москве" type="date" required min={today} value={day} onChange={(event) => setDay(event.target.value)} />
      <Button size="sm" type="submit" variant="primary" disabled={busy || day < today || day === order.deadlineOn}>Перенести</Button>
      {order.deadlineOn && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save(null)}>Убрать срок</Button>}
    </form>
  );
}
