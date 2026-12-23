import { ChevronLeft, ChevronRight } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CustomBoardOrder } from "@agency_hub_core/contracts";
import { Button, cx, IconButton } from "@agency_hub_core/ui";
import { addDays, mondayOf } from "@agency_hub_core/ui/moscow";
import { prefetchCustomOrder } from "./data";
import { useQuickStep } from "./facts-actions";
import { CF_EASE, prefersReducedMotion } from "./facts-motion";
import { OrderList, type CardView } from "./facts-row";
import { stageOf, tint } from "./facts-steps";
import { fanName, monthTitle, todayOf, toneOf, weekDay, WEEKDAYS } from "./facts-words";

/** Three weeks, one week per arrow. Orders outside the grid and the selected card stay below it. */
export function CalendarView({ orders, view, canMove, animateEnter = false }: {
  orders: readonly CustomBoardOrder[]; view: CardView; canMove: boolean; animateEnter?: boolean;
}) {
  const qc = useQueryClient();
  const today = todayOf(view.now);
  const [offset, setOffset] = useState(0);
  const [drag, setDrag] = useState<CustomBoardOrder | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The order dropped on another day: it stands there, pale, until the board has its next version. */
  const [moving, setMoving] = useState<{ id: number; version: number; day: string } | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const prevOffsetRef = useRef(0);
  const step = useQuickStep();
  const start = addDays(mondayOf(today), 7 * offset);
  const days = Array.from({ length: 21 }, (_, i) => addDays(start, i));
  const isMoving = (order: CustomBoardOrder) => moving?.id === order.id && moving.version === order.version;
  const dayOf = (order: CustomBoardOrder) => isMoving(order) ? moving!.day : order.deadlineOn;
  const below = orders.filter((order) => {
    const day = dayOf(order);
    return view.code === order.code || !day || !days.includes(day);
  });

  useLayoutEffect(() => {
    const prev = prevOffsetRef.current;
    prevOffsetRef.current = offset;
    const grid = gridRef.current;
    if (prev === offset || !grid || !grid.animate || prefersReducedMotion()) return;
    const dir = offset > prev ? 1 : -1;
    grid.animate(
      [
        { opacity: 0.5, transform: `translate3d(${dir * 14}px, 0, 0)` },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      { duration: 200, easing: CF_EASE },
    );
  }, [offset]);

  const endDrag = () => {
    setDrag(null);
    setOver(null);
  };
  const drop = async (day: string) => {
    endDrag();
    if (!drag || busy || !canMove || day < today || day === drag.deadlineOn) return;
    setBusy(true);
    setMoving({ id: drag.id, version: drag.version, day });
    if (!await step.apply(drag, { action: "deadline", deadlineOn: day })) setMoving(null);
    setBusy(false);
  };
  return (
    <>
      <section className={cx("cf-cal", animateEnter && "cf-view-in")} aria-label="Сроки заказов">
        <div className="cf-cal__h">
          <h2 aria-live="polite">{monthTitle(days[10]!)}</h2>
          {offset !== 0 && <Button size="sm" variant="ghost" onClick={() => setOffset(0)}>Сегодня</Button>}
          <IconButton label="Неделей раньше" icon={ChevronLeft} size="sm" variant="ghost" onClick={() => setOffset(offset - 1)} />
          <IconButton label="Неделей позже" icon={ChevronRight} size="sm" variant="ghost" onClick={() => setOffset(offset + 1)} />
        </div>
        <div ref={gridRef} className="cf-cal__g">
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
              {orders.filter((order) => dayOf(order) === day).map((order) => {
                const stage = stageOf(order, view.now);
                const open = view.code === order.code;
                const waits = busy && isMoving(order);
                const text = `${fanName(order)} · ${order.code} · ${weekDay(day)} · ${stage.action}`;
                return (
                  <button type="button" key={order.id} title={text} aria-label={text} aria-expanded={open} aria-busy={waits || undefined}
                    className={cx("cf-ev", tint(order.model), (toneOf(order) === "danger" || day < today) && "cf-ev--bad",
                      open && "cf-ev--on", (waits || drag?.id === order.id) && "cf-ev--drag")}
                    draggable={canMove && !busy} onDragEnd={endDrag}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", order.code);
                      setDrag(order);
                    }}
                    onPointerDown={(event) => { if (!open && event.button === 0) prefetchCustomOrder(qc, order.code); }}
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
