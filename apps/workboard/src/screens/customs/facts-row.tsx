import { AlarmClock, Check, ChevronDown, type LucideIcon } from "lucide-react";
import { previewId } from "@/app/edition";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CustomBoardOrder } from "@agency_hub_core/contracts";
import { Button, cx, ErrorState, Skeleton } from "@agency_hub_core/ui";
import { prefetchCustomOrder, readFailure, useCustomOrder } from "./data";
import { useQuickStep } from "./facts-actions";
import { CF_EASE, Collapse, prefersReducedMotion, scrollBehavior } from "./facts-motion";
import { OrderBody } from "./facts-order";
import { FactChain, stageOf, tint } from "./facts-steps";
import { dueWords, fanName, initialsOf, moneyWords, priceOf, priority, toneOf } from "./facts-words";
import { ASKS, StepModal } from "./index";

export interface CardView {
  code: string | null;
  toggle: (code: string) => void;
  closeCompleted: () => void;
  now: string;
  owner: boolean;
  narrow: boolean;
}

export function FanLabel({ name, code, info, model }: { name: string; code?: string; info: string; model: string | null }) {
  return (
    <div className="cf-fan">
      <span className={cx("cf-ava", tint(model))} aria-hidden>{initialsOf(name) || "?"}</span>
      <div className="cf-fan__t">
        <div><b>{name}</b>{code && <i>{code}</i>}</div>
        <small>{info}</small>
      </div>
    </div>
  );
}

function OrderSkeleton() {
  return (
    <div className="cf-body cf-body--skel" aria-busy="true">
      <Skeleton height={54} />
      <Skeleton height={88} />
      <Skeleton width="55%" height={30} />
    </div>
  );
}

function OrderRow({ order, view, gap }: { order: CustomBoardOrder; view: CardView; gap: boolean }) {
  const { code, holdReason } = order;
  const qc = useQueryClient();
  const open = view.code === code;
  const stage = stageOf(order, view.now);
  const due = dueWords(order);
  const danger = toneOf(order) === "danger";
  const urgent = danger || (order.dueLeftDays !== null && order.dueLeftDays < 0 && !holdReason);
  const next = holdReason || order.issue || order.facts.paid.value === "conflict" ? null
    : order.move?.giver === "taker" && order.facts.given.value === "wait" ? "given"
    : order.facts.atModel.value === "wait" ? "at_model" : null;
  // The board does not carry per-person permissions. Never infer a teammate's write access from their role.
  const read = useCustomOrder(code, { enabled: open || (next !== null && !view.owner) });
  const quick = previewId === null && next && (view.owner || read.data?.actions.includes(next)) ? next : null;
  const [ask, setAsk] = useState<typeof quick>(null);
  const [busy, setBusy] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  const animation = useRef<Animation | null>(null);
  const showedSkeletonRef = useRef(false);
  if (!open) showedSkeletonRef.current = false;
  else if (read.isPending) showedSkeletonRef.current = true;
  const step = useQuickStep(async (result) => {
    const element = row.current;
    if (!element || result.order.state !== "given") return;
    if (element.animate && !prefersReducedMotion()) {
      // Only collapse after a successful write, before the refreshed board removes the row.
      // Collapse margin, borders and the 8px flex gap together so nothing snaps when React unmounts the row.
      element.classList.add("cf-card--complete");
      const height = element.offsetHeight;
      const mt = parseFloat(getComputedStyle(element).marginTop) || 0;
      const hasSibling = Boolean(element.nextElementSibling || element.previousElementSibling);
      animation.current = element.animate(
        [
          {
            height: `${height}px`,
            marginTop: `${mt}px`,
            marginBottom: "0px",
            borderTopWidth: "1px",
            borderBottomWidth: "1px",
            opacity: 1,
            transform: "scale(1)",
          },
          {
            height: "0px",
            marginTop: "0px",
            marginBottom: hasSibling ? "-8px" : "0px",
            borderTopWidth: "0px",
            borderBottomWidth: "0px",
            opacity: 0,
            transform: "scale(0.985)",
          },
        ],
        { delay: 220, duration: 240, easing: CF_EASE, fill: "forwards" },
      );
      await animation.current.finished.catch(() => {});
    }
    if (open && row.current?.classList.contains("cf-card--open")) view.closeCompleted();
  });
  const { refetch, data } = read;
  useEffect(() => {
    if (open && data && data.order.version < order.version) void refetch();
  }, [open, order.version, data, refetch]);
  useEffect(() => {
    const element = row.current;
    if (!element || !open) return;
    const scrollIfNeeded = () => {
      const rect = element.getBoundingClientRect();
      if (rect.top < 72 || rect.top > window.innerHeight - 330) {
        element.scrollIntoView({ block: "start", behavior: scrollBehavior() });
      }
    };
    const rect = element.getBoundingClientRect();
    let closingAbove = false;
    for (const el of document.querySelectorAll<HTMLElement>('.cf-collapse[data-phase="closing"]')) {
      if (el.getBoundingClientRect().bottom <= rect.top + 4) {
        closingAbove = true;
        break;
      }
    }
    if (!closingAbove) {
      scrollIfNeeded();
      return;
    }
    // Wait for a collapsing card above to finish before deciding whether to scroll, avoiding scroll tug-of-war.
    const timer = window.setTimeout(scrollIfNeeded, 280);
    return () => window.clearTimeout(timer);
  }, [open]);
  const complete = async () => {
    if (!quick || busy) return;
    if (quick === "at_model" || order.fanAskedAt) {
      setAsk(quick);
      return;
    }
    setBusy(true);
    await step.apply(order, { action: "given" });
    // A failed board refresh must not leave the old row invisible.
    animation.current?.cancel();
    row.current?.classList.remove("cf-card--complete");
    setBusy(false);
  };
  const bodyKey = read.isPending ? "loading" : read.isError || !data ? "error" : "ready";
  return (
    <li ref={row} className={cx("cf-card", urgent && "cf-card--bad", gap && "cf-card--gap", open && "cf-card--open")} data-order={code}>
      <div className={cx("cf-row", quick && "cf-row--hot")}>
        <button type="button" className="cf-hit" aria-expanded={open} aria-label={`${fanName(order)}, ${code}, ${stage.action}`}
          title={[order.reason, order.move?.what].filter(Boolean).join(" · ")}
          onPointerDown={(event) => { if (!open && event.button === 0) prefetchCustomOrder(qc, code); }}
          onClick={() => view.toggle(code)} />
        <div className="cf-due">
          <b className={`cf-tone-${due.tone}`}>{due.tone === "danger" && <AlarmClock />}{due.big}</b>
          <small>{due.small}</small>
        </div>
        <FanLabel name={fanName(order)} code={code} model={order.model} info={[order.volume, order.pageLabel ?? "страница не определена"].filter(Boolean).join(", ")} />
        <FactChain order={order} Icon={stage.Icon} />
        <div className="cf-stage">
          <b>{stage.action}</b>
          <small>
            {stage.who && <>
              <span className={cx("cf-face", order.move?.whoKind === "model" && tint(order.model))} aria-hidden>{stage.who[0]}</span>
              <span>{stage.who}</span>
            </>}
            {stage.note && <span className={danger ? "cf-tone-danger" : undefined}>{stage.note}</span>}
          </small>
        </div>
        <div className={cx("cf-price", order.priceMills === null && "cf-muted")}>
          {order.priceMills === null && !order.paidGrossMills ? "—" : moneyWords(priceOf(order))}
        </div>
        <div className="cf-act">
          {quick && <Button variant="primary" icon={Check} size="sm" loading={busy} onClick={() => void complete()}
            title={quick === "given" ? "Отметить как отданный фану. Сообщение не отправляется." : "Отметить передачу модели"}>Готово</Button>}
          <ChevronDown size={16} className="cf-chev" aria-hidden />
        </div>
      </div>
      <Collapse open={open} contentKey={bodyKey}>
        {read.isPending ? <OrderSkeleton />
          : read.isError || !data ? <div className="cf-body"><ErrorState onRetry={() => void read.refetch()}>{readFailure(read.error)}</ErrorState></div>
          : <div className={showedSkeletonRef.current ? "cf-swap-in" : undefined}><OrderBody detail={data} viewerOwner={view.owner} narrow={view.narrow} inline /></div>}
      </Collapse>
      {ask && ask === quick && <StepModal ask={ASKS[ask]!} code={code} initial="" parts={[]} onClose={() => setAsk(null)} />}
    </li>
  );
}

export function OrderList({ orders, view, className }: { orders: readonly CustomBoardOrder[]; view: CardView; className?: string }) {
  if (!orders.length) return null;
  return (
    <ul className={cx("cf-orders", className)}>
      {orders.map((order, i) => <OrderRow key={order.id} order={order} view={view} gap={i > 0 && priority(orders[i - 1]!) && !priority(order)} />)}
    </ul>
  );
}

export function Fold({ icon: Icon, label, count, hint, amount, reveal, children, warn = false }: {
  icon: LucideIcon; label: string; count: number; hint: string; amount?: number;
  reveal: string | null; children: ReactNode; warn?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [hidden, setHidden] = useState<string | null>(null);
  const open = reveal ? hidden !== reveal : expanded;
  if (!count) return null;
  return (
    <section className={cx("cf-fold", warn && "cf-fold--warn")}>
      <button type="button" className="cf-fold__h" aria-expanded={open}
        onClick={() => {
          if (reveal) setHidden(open ? reveal : null);
          setExpanded(!open);
        }}>
        <Icon size={17} aria-hidden /><b>{label}</b><i>{count}</i>
        <span className={cx("cf-fold__hint", open && "cf-fold__hint--hide")} aria-hidden={open || undefined}>{hint}</span>
        <span className="cf-num">{amount !== undefined && moneyWords(amount)}</span>
        <ChevronDown size={16} className="cf-chev" aria-hidden />
      </button>
      <Collapse open={open} className="cf-fold__wrap">
        <div className="cf-fold__body">{children}</div>
      </Collapse>
    </section>
  );
}
