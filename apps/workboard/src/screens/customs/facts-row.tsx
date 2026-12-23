import { AlarmClock, Check, ChevronDown, type LucideIcon } from "lucide-react";
import { previewId } from "@/app/document";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CustomBoardOrder } from "@agency_hub_core/contracts";
import { Button, cx, ErrorState, Skeleton } from "@agency_hub_core/ui";
import { prefetchCustomOrder, readFailure, useCustomOrder } from "./data";
import { useQuickStep } from "./facts-actions";
import { CF_EASE, Collapse, prefersReducedMotion, useOpenCardInWindow } from "./facts-motion";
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

const OrderRow = memo(function OrderRow({ order, view, open, gap }: {
  order: CustomBoardOrder; view: Omit<CardView, "code">; open: boolean; gap: boolean;
}) {
  const { code, holdReason } = order;
  const qc = useQueryClient();
  const stage = stageOf(order, view.now);
  const due = dueWords(order);
  const danger = toneOf(order) === "danger";
  const urgent = danger || (order.dueLeftDays !== null && order.dueLeftDays < 0 && !holdReason);
  const next = holdReason || order.issue || order.facts.paid.value === "conflict" ? null
    : order.move?.giver === "taker" && order.facts.given.value === "wait" ? "given"
    : order.facts.atModel.value === "wait" ? "at_model" : null;
  // A compact row carries Hub's own permissions. Only an older board needs a detail read to learn them.
  const needRights = order.quickActions === undefined && !view.owner && next !== null && previewId === null;
  const read = useCustomOrder(code, { enabled: open || needRights });
  const quick = previewId === null && next && (order.quickActions?.includes(next) ?? (view.owner || read.data?.actions.includes(next))) ? next : null;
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
  const bodyKey = read.isPending ? "loading" : read.isError || !data ? "error" : "ready";
  useOpenCardInWindow(row, open, bodyKey);
  const complete = async () => {
    if (!quick || busy) return;
    if (quick === "at_model" || order.fanAskedAt) {
      setAsk(quick);
      return;
    }
    setBusy(true);
    await step.apply(order, { action: "given" });
    // The board read again is drawn a task later and takes the row away: shown before that, the row would flash.
    await new Promise((drawn) => setTimeout(drawn));
    // A failed board refresh must not leave the old row invisible.
    animation.current?.cancel();
    row.current?.classList.remove("cf-card--complete");
    setBusy(false);
  };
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
});

export function OrderList({ orders, view, className }: { orders: readonly CustomBoardOrder[]; view: CardView; className?: string }) {
  // Opening one order affects only that card and the one closing. Actions must still see the latest URL filters.
  const current = useRef(view);
  useLayoutEffect(() => { current.current = view; }, [view]);
  const options = useMemo<Omit<CardView, "code">>(() => ({
    now: view.now, owner: view.owner, narrow: view.narrow,
    toggle: (code) => current.current.toggle(code),
    closeCompleted: () => current.current.closeCompleted(),
  }), [view.now, view.owner, view.narrow]);
  if (!orders.length) return null;
  return (
    <ul className={cx("cf-orders", className)}>
      {orders.map((order, i) => <OrderRow key={order.id} order={order} view={options} open={view.code === order.code}
        gap={i > 0 && priority(orders[i - 1]!) && !priority(order)} />)}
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
