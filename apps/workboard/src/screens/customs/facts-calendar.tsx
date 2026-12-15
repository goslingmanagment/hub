import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { CustomBoardOrder } from "@agency_hub_core/contracts";
import { Button, cx, IconButton } from "@agency_hub_core/ui";
import { addDays, mondayOf } from "@agency_hub_core/ui/moscow";
import { useQuickStep } from "./facts-actions";
import { OrderList, type CardView } from "./facts-row";
import { stageOf, tint } from "./facts-steps";
import { fanName, monthTitle, todayOf, toneOf, weekDay, WEEKDAYS } from "./facts-words";

/** Three weeks, one week per arrow. Orders outside the grid and the selected card stay below it. */
export function CalendarView({ orders, view, canMove }: {
  orders: readonly CustomBoardOrder[]; view: CardView; canMove: boolean;
}) {
  const today = todayOf(view.now);
  const [offset, setOffset] = useState(0);
  const [drag, setDrag] = useState<CustomBoardOrder | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const step = useQuickStep();
  const start = addDays(mondayOf(today), 7 * offset);
  const days = Array.from({ length: 21 }, (_, i) => addDays(start, i));
  const below = orders.filter((order) => view.code === order.code || !order.deadlineOn || !days.includes(order.deadlineOn));
  const endDrag = () => {
    setDrag(null);
    setOver(null);
  };
  const drop = async (day: string) => {
    endDrag();
    if (!drag || busy || !canMove || day < today || day === drag.deadlineOn) return;
    setBusy(true);
    await step.apply(drag, { action: "deadline", deadlineOn: day });
    setBusy(false);
  };
  return (
    <>
      <section className="cf-cal" aria-label="Сроки заказов">
        <div className="cf-cal__h">
          <h2 aria-live="polite">{monthTitle(days[10]!)}</h2>
          {offset !== 0 && <Button size="sm" variant="ghost" onClick={() => setOffset(0)}>Сегодня</Button>}
          <IconButton label="Неделей раньше" icon={ChevronLeft} size="sm" variant="ghost" onClick={() => setOffset(offset - 1)} />
          <IconButton label="Неделей позже" icon={ChevronRight} size="sm" variant="ghost" onClick={() => setOffset(offset + 1)} />
        </div>
        <div className="cf-cal__g">
          {WEEKDAYS.map((day) => <div key={day} className="cf-cal__wd">{day}</div>)}
          {days.map((day, i) => (
            <div key={day} data-day={day}
              className={cx("cf-day", day === today && "cf-day--now", day < today && "cf-day--past",
                i % 7 > 4 && "cf-day--rest", over === day && "cf-day--over")}
              onDragOver={(event) => {
                if (!drag || day < today || day === drag.deadlineOn) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setOver(day);
              }}
              onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null); }}
              onDrop={(event) => { event.preventDefault(); void drop(day); }}
            >
              <span title={weekDay(day)}>{Number(day.slice(8))}</span>
              {orders.filter((order) => order.deadlineOn === day).map((order) => {
                const stage = stageOf(order, view.now);
                const open = view.code === order.code;
                const text = `${fanName(order)} · ${order.code} · ${weekDay(day)} · ${stage.action}`;
                return (
                  <button type="button" key={order.id} title={text} aria-label={text} aria-expanded={open}
                    className={cx("cf-ev", tint(order.model), (toneOf(order) === "danger" || day < today) && "cf-ev--bad",
                      open && "cf-ev--on", drag?.id === order.id && "cf-ev--drag")}
                    draggable={canMove && !busy} onDragEnd={endDrag}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", order.code);
                      setDrag(order);
                    }}
                    onClick={() => view.toggle(order.code)}
                  >
                    <b>{fanName(order)}</b>
                    <small><stage.Icon /><span>{stage.who ?? stage.action}</span></small>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </section>
      <OrderList orders={below} view={view} />
    </>
  );
}
