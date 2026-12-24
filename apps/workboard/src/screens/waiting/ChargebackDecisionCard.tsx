import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  ReversalDeductionEvent,
  ReversalDeductionQuote,
  ReversalDeductionsDecideBody,
  ReversalDeductionsDecideResponse,
  ReversalDeductionsQueueResponse,
} from "@agency_hub_core/contracts";
import { millsFromInteger, millsToNumber, sumMills } from "@agency_hub_core/shared";
import { Badge, Button, Money, Notice, TextInput, toast } from "@agency_hub_core/ui";
import { formatDateTime, formatDay, formatMills } from "@agency_hub_core/ui/format";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { kernel } from "@/shared/hub";
import { useMoneyOff } from "@/shared/rows/useBuilt";
import { ChainMoney } from "@/shared/saleChain";
import { dropMatters } from "./answered";
import {
  buildAgencyDecision,
  buildCustomDecision,
  buildFullDeductDecision,
  buildPartialQuoteRequest,
  effectiveTargetQuote,
  formatDollarInput,
  groupChargebackEvents,
  halfBaseMills,
  liveQuoteKey,
  parseDollarInputToMills,
  reversalTargetLabel,
  serverQuotedBaseMills,
  type ChargebackGroup,
  type ChargebackTargetEntry,
} from "./chargebackModel";
import "./chargebacks.css";

/**
 * Reusable owner decision card for chargebacks/refunds: pending ones in Workboard «Ждут вас → Чарджбэки» and inline
 * inside `PayoutBrief`; decided ones under «Решённые» there (the badge says the decision, the buttons change it).
 * Supports one-click batch deduct/agency, paid-day warning (with «На агентство» emphasized),
 * departed chatter / pot cap hints, shift report comment, and inline partial editor with live Ledger quotes.
 * No Telegram controls and no «Не согласен» button (owner decision).
 */

const SALE_KIND_WORDS: Readonly<Record<string, string>> = {
  message_purchase: "PPV",
  post_purchase: "пост",
  tip: "чаевые",
  stream_tip: "чаевые",
  subscription: "подписка",
};

function decideErrorWords(error: unknown): string {
  const status = hubErrorStatus(error);
  if (status === 409) return "Цели по чарджбэку изменились — обновили карточку, проверьте и повторите.";
  if (status === 403) return "Решать чарджбэки может только владелец боевого контура.";
  if (status === null || status >= 500) return "Hub не ответил: проверьте, сохранилось ли решение.";
  return error instanceof Error ? error.message : "Не удалось сохранить решение.";
}

/** What the editor starts from: the decision standing now (a decided event's base), else the whole base. */
function initialBaseMills(entry: ChargebackTargetEntry): number {
  return Math.min(entry.target.maxBaseMills, serverQuotedBaseMills(entry.event, entry.target));
}

const MODE_WORDS: Readonly<Record<"deduct" | "agency", string>> = { deduct: "Вычет", agency: "На агентство" };

function percentWords(rate: number): string {
  const pct = rate * 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export function ChargebackDecisionList({
  events,
  compact = false,
  onDecided,
}: {
  events: readonly ReversalDeductionEvent[];
  compact?: boolean;
  onDecided?: (response: ReversalDeductionsDecideResponse) => void;
}) {
  const groups = useMemo(() => groupChargebackEvents(events), [events]);
  if (groups.length === 0) return null;
  return (
    <div className={compact ? "cb-list cb-list--compact" : "cb-list"}>
      {groups.map((group) => (
        <ChargebackDecisionCard key={group.key} group={group} compact={compact} onDecided={onDecided} />
      ))}
    </div>
  );
}

export function ChargebackDecisionCard({
  group,
  compact = false,
  onDecided,
}: {
  group: ChargebackGroup;
  compact?: boolean;
  onDecided?: (response: ReversalDeductionsDecideResponse) => void;
}) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [partialOpen, setPartialOpen] = useState(false);
  /** What the editor opened on; null — a refusal said it is another now: the one shown. */
  const [opened, setOpened] = useState<ChargebackGroup | null>(null);
  const [note, setNote] = useState("");
  const [inputs, setInputs] = useState<Record<string, string>>(() =>
    Object.fromEntries(group.targets.map((entry) => [entry.key, formatDollarInput(initialBaseMills(entry))])),
  );
  const [liveQuotes, setLiveQuotes] = useState<Map<string, ReversalDeductionQuote>>(() => new Map());
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteFailed, setQuoteFailed] = useState(false);
  // The request the live quotes last answered: until the current one is answered its amount is «считаем».
  const [answeredKey, setAnsweredKey] = useState<string | null>(null);

  // Keep input map synchronized when group targets refresh.
  useEffect(() => {
    setInputs((prev) => {
      if (Object.keys(prev).length === group.targets.length && group.targets.every((entry) => prev[entry.key] !== undefined)) return prev;
      const next: Record<string, string> = {};
      for (const entry of group.targets) {
        next[entry.key] = prev[entry.key] ?? formatDollarInput(initialBaseMills(entry));
      }
      return next;
    });
  }, [group.targets]);

  const parsedInputs = useMemo(() => {
    const values: Record<string, number> = {};
    const errors: Record<string, string> = {};
    for (const entry of group.targets) {
      const raw = inputs[entry.key] ?? formatDollarInput(initialBaseMills(entry));
      const parsed = parseDollarInputToMills(raw, entry.target.maxBaseMills);
      if (parsed.error !== null || parsed.mills === null) {
        errors[entry.key] = parsed.error ?? "Некорректная сумма";
      } else {
        values[entry.key] = parsed.mills;
      }
    }
    return { values, errors, valid: Object.keys(errors).length === 0 };
  }, [group.targets, inputs]);

  // Fetch live Ledger pay quotes when the partial editor is open and values change.
  const quotePayload = useMemo(
    () => (partialOpen && parsedInputs.valid ? buildPartialQuoteRequest(group, parsedInputs.values) : []),
    [group, partialOpen, parsedInputs],
  );
  const quotePayloadKey = useMemo(() => JSON.stringify(quotePayload), [quotePayload]);

  useEffect(() => {
    if (!partialOpen || !parsedInputs.valid || quotePayload.length === 0) return;
    let active = true;
    const timer = window.setTimeout(() => {
      setQuoteLoading(true);
      setQuoteFailed(false);
      void kernel.reversalDeductionsQuote({ body: { items: quotePayload } }).then(
        (res) => {
          if (!active) return;
          setQuoteLoading(false);
          if (!res.available) {
            setQuoteFailed(true);
            return;
          }
          // Each quote under the base it was counted for: a quote of another base never stands for the chosen one.
          setLiveQuotes((prev) => {
            const map = new Map(prev);
            for (const item of res.items) {
              map.set(liveQuoteKey(item.transactionId, item.person, item.reportDate, item.baseMills), item.quote);
            }
            return map;
          });
          setAnsweredKey(quotePayloadKey);
        },
        () => {
          if (!active) return;
          setQuoteLoading(false);
          setQuoteFailed(true);
        },
      );
    }, 220);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [partialOpen, parsedInputs.valid, quotePayloadKey, quotePayload]);

  const decideMutation = useMutation({
    mutationFn: (body: ReversalDeductionsDecideBody) => kernel.reversalDeductionsDecide({ body }),
    onSuccess: async (res, body) => {
      const decided = new Set(body.decisions.map((one) => one.reversalId));
      queryClient.setQueriesData<ReversalDeductionsQueueResponse>({ queryKey: ["reversal-deductions", "pending"] }, (queue) =>
        queue && { ...queue, events: queue.events.filter((event) => !decided.has(event.reversalId)) });
      dropMatters(queryClient, ({ kind, evidence }) => kind === "chargeback.review" && typeof evidence.eventId === "number" && decided.has(evidence.eventId));
      setPartialOpen(false);
      setNote("");
      onDecided?.(res);
      toast.success(res.changed ? "Решение по чарджбэку сохранено" : "Решение уже записано");
      // A card of a payout or of the decided ones stays: its buttons wait until it is read again with the decision in it.
      await Promise.all([["reversal-deductions"], ["matters"], ["payouts"], ["pots"], ["pot"]].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
    onError: (error) => {
      if (hubErrorStatus(error) === 409) {
        setOpened(null);
        void queryClient.invalidateQueries({ queryKey: ["reversal-deductions"] });
        void queryClient.invalidateQueries({ queryKey: ["payouts"] });
      }
      toast.error(decideErrorWords(error));
    },
  });

  const partialTotalBaseMills = useMemo(() => {
    if (!parsedInputs.valid) return null;
    const parts = group.targets.map((entry) => millsFromInteger(parsedInputs.values[entry.key] ?? 0));
    return parts.length === 0 ? 0 : millsToNumber(sumMills(parts));
  }, [group.targets, parsedInputs]);

  const partialTotalWantMills = useMemo(() => {
    if (!parsedInputs.valid || !group.hasPersonTargets) return null;
    const parts = [];
    for (const entry of group.targets) {
      if (entry.target.target !== "person") continue;
      const chosenBase = parsedInputs.values[entry.key] ?? 0;
      if (chosenBase === 0) continue;
      const q = effectiveTargetQuote(entry, liveQuotes, chosenBase);
      if (q === null) return null;
      parts.push(millsFromInteger(q.wantMills));
    }
    return parts.length === 0 ? 0 : millsToNumber(sumMills(parts));
  }, [group.hasPersonTargets, group.targets, liveQuotes, parsedInputs]);

  const count = group.events.length;
  const kindWord = group.kind === "refund" ? "Возврат" : "Чарджбэк";
  const deductLabel = (() => {
    const verb = count > 1 ? "Вычесть все" : "Вычесть";
    if (group.totalWantMills !== null && !group.hasPotTargets) {
      return `${verb} (−${formatMills(group.totalWantMills)})`;
    }
    if (group.hasPotTargets && !group.hasPersonTargets) {
      return `${verb} из общака (${formatMills(group.totalMaxBaseMills)})`;
    }
    return `${verb} (база ${formatMills(group.totalMaxBaseMills)})`;
  })();

  const busy = useMoneyOff() || decideMutation.isPending;
  const quoteWaiting = quoteLoading
    || (partialOpen && parsedInputs.valid && quotePayload.length > 0 && !quoteFailed && answeredKey !== quotePayloadKey);
  const decidedModes = [...new Set(
    group.events.flatMap((ev) => (ev.pending || ev.mode === "pending" ? [] : [ev.mode])),
  )];
  const decidedAt = group.events.reduce<string | null>(
    (latest, ev) => (ev.decidedAt !== null && (latest === null || ev.decidedAt > latest) ? ev.decidedAt : latest),
    null,
  );

  return (
    <article className={compact ? "cb-card cb-card--compact" : "cb-card"}>
      <header className="cb-card__head">
        <div className="cb-card__title">
          <strong>{group.fanLabel}</strong>
          {count > 1 && <Badge tone="warning">×{count}</Badge>}
          {decidedModes.map((mode) => (
            <Badge key={mode} tone="info" {...(decidedAt === null ? {} : { title: `Решено ${formatDateTime(decidedAt)}` })}>
              {MODE_WORDS[mode]}
            </Badge>
          ))}
          <span className="cb-card__meta">
            {kindWord} · {group.pageLabel}
            {group.reportDate && <> · смена {formatDay(group.reportDate)}</>}
            {group.targetLabels.length > 0 && <> · {group.targetLabels.join(", ")}</>}
            {group.customCodes.length > 0 && <> · кастом {group.customCodes.join(", ")}</>}
          </span>
        </div>
        <div className="cb-card__money">
          <Money mills={millsFromInteger(group.totalMaxBaseMills)} strong />
          <span className="cb-card__money-sub">
            {group.totalWantMills !== null && !group.hasPotTargets
              ? `к вычету −${formatMills(group.totalWantMills)}`
              : "база к вычету"}
          </span>
        </div>
      </header>

      {group.anyDayPaid && (
        <Notice tone="warning" title={
          group.paidByDocs.length > 0
            ? `День уже выплачен (${group.paidByDocs.map((doc) => `#${doc}`).join(", ")})`
            : "День уже выплачен"
        }>
          Обычно такие чарджбэки берём на агентство, но можно и вычесть — вычет перенесётся на следующую выплату.
        </Notice>
      )}

      {!group.anyDayPaid && group.quoteMissing && (
        <Notice tone="warning" title="Учёт не ответил: не видно, выплачен ли день — проверьте перед «Вычесть»" />
      )}

      {(group.anyPersonDeparted || group.totalPotDepartedShareMills > 0) && (
        <p className="cb-card__hint">
          {group.anyPersonDeparted && (
            <>
              Ушедший чаттер: вычет ограничен текущим остатком
              {group.departedCapMills !== null ? ` (лимит ${formatMills(group.departedCapMills)})` : ""}.
            </>
          )}
          {group.anyPersonDeparted && group.totalPotDepartedShareMills > 0 && " "}
          {group.totalPotDepartedShareMills > 0 && (
            <>
              В общаке доля ушедших участников ({formatMills(group.totalPotDepartedShareMills)}) не вычитается.
            </>
          )}
        </p>
      )}

      {group.shiftComments.length > 0 && (
        <p className="cb-card__comment">
          Комментарий смены: «{group.shiftComments.join(" / ")}»
        </p>
      )}

      {count > 1 && (
        <div className="cb-card__details">
          <button
            type="button"
            className="cb-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
            {expanded
              ? "Скрыть продажи"
              : `Показать ${count} ${ruPlural(count, "продажу", "продажи", "продаж")}`}
          </button>
          {expanded && (
            <ul className="cb-sales">
              {group.events.map((ev) => (
                <li key={ev.reversalId} className="cb-sale">
                  <span>
                    {formatDateTime(ev.saleOccurredAt, { yearUnlessCurrent: true })} ·{" "}
                    {SALE_KIND_WORDS[ev.saleKind] ?? ev.saleKind}
                    {ev.reversedAt && <span className="cb-sale__sub"> · возврат {formatDay(ev.reversedAt)}</span>}
                  </span>
                  <ChainMoney saleId={ev.transactionId}>
                    <Money mills={millsFromInteger(ev.saleNetMills)} />
                  </ChainMoney>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {count === 1 && group.events[0] && (
        <div className="cb-card__single">
          <span>
            Продажа {formatDateTime(group.events[0].saleOccurredAt, { yearUnlessCurrent: true })} ·{" "}
            {SALE_KIND_WORDS[group.events[0].saleKind] ?? group.events[0].saleKind}
            {group.events[0].reversedAt && <> · возврат {formatDay(group.events[0].reversedAt)}</>}
          </span>
          <ChainMoney saleId={group.events[0].transactionId}>
            <Money mills={millsFromInteger(group.events[0].saleNetMills)} />
          </ChainMoney>
        </div>
      )}

      <div className="cb-card__actions">
        {group.anyDayPaid ? (
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => decideMutation.mutate(buildAgencyDecision(group, note))}
            >
              На агентство
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => decideMutation.mutate(buildFullDeductDecision(group, note))}
            >
              {deductLabel}
            </Button>
          </>
        ) : (
          <>
            {/* Without the ledger's answer neither is the default: whether the day is paid is not known. */}
            <Button
              size="sm"
              variant={group.quoteMissing ? "secondary" : "primary"}
              disabled={busy}
              onClick={() => decideMutation.mutate(buildFullDeductDecision(group, note))}
            >
              {deductLabel}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => decideMutation.mutate(buildAgencyDecision(group, note))}
            >
              На агентство
            </Button>
          </>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setOpened(group);
            setPartialOpen((open) => !open);
          }}
        >
          {partialOpen ? "Скрыть детали" : "Частично…"}
        </Button>
      </div>

      {partialOpen && (
        <div className="cb-partial">
          <div className="cb-partial__rows">
            {group.targets.map((entry) => {
              const { event, target } = entry;
              const raw = inputs[entry.key] ?? formatDollarInput(initialBaseMills(entry));
              const err = parsedInputs.errors[entry.key];
              const chosenMills = parsedInputs.values[entry.key] ?? 0;
              const q = effectiveTargetQuote(entry, liveQuotes, chosenMills);
              return (
                <div key={entry.key} className="cb-partial__row">
                  <div className="cb-partial__who">
                    <strong>{reversalTargetLabel(target)}</strong>
                    <span className="cb-partial__meta">
                      {count > 1 && <>{formatDateTime(event.saleOccurredAt, { yearUnlessCurrent: true })} · </>}
                      макс. база <Money mills={millsFromInteger(target.maxBaseMills)} />
                      {target.target === "person" && q !== null && chosenMills > 0 && (
                        <> · {percentWords(q.rate)} = −<Money mills={millsFromInteger(q.wantMills)} /></>
                      )}
                      {target.target === "person" && chosenMills === 0 && <> · на агентство</>}
                    </span>
                  </div>
                  <div className="cb-partial__controls">
                    <div className="cb-presets">
                      <button
                        type="button"
                        className="wt-preset"
                        aria-pressed={chosenMills === target.maxBaseMills}
                        onClick={() => setInputs((prev) => ({ ...prev, [entry.key]: formatDollarInput(target.maxBaseMills) }))}
                      >
                        100%
                      </button>
                      <button
                        type="button"
                        className="wt-preset"
                        aria-pressed={chosenMills === halfBaseMills(target.maxBaseMills)}
                        onClick={() => setInputs((prev) => ({ ...prev, [entry.key]: formatDollarInput(halfBaseMills(target.maxBaseMills)) }))}
                      >
                        50%
                      </button>
                      <button
                        type="button"
                        className="wt-preset"
                        aria-pressed={chosenMills === 0}
                        onClick={() => setInputs((prev) => ({ ...prev, [entry.key]: "0.00" }))}
                      >
                        0%
                      </button>
                    </div>
                    <TextInput
                      aria-label={`База к вычету для ${reversalTargetLabel(target)}`}
                      className="cb-partial__input"
                      inputMode="decimal"
                      value={raw}
                      onChange={(e) => setInputs((prev) => ({ ...prev, [entry.key]: e.target.value }))}
                    />
                  </div>
                  {err && <span className="cb-partial__err">{err}</span>}
                </div>
              );
            })}
          </div>

          <TextInput
            aria-label="Короткая заметка к решению (необязательно)"
            placeholder="Заметка к решению (необязательно, до 500 символов)"
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />

          <div className="cb-partial__footer">
            <span className="cb-partial__summary">
              {partialTotalBaseMills === null ? (
                "Проверьте введённые суммы"
              ) : partialTotalBaseMills === 0 ? (
                "Итого: всё на агентство"
              ) : (
                <>
                  База: <Money mills={millsFromInteger(partialTotalBaseMills)} strong />
                  {partialTotalWantMills !== null ? (
                    <> · вычет из ЗП: −<Money mills={millsFromInteger(partialTotalWantMills)} strong /></>
                  ) : quoteWaiting ? (
                    " · считаем вычет…"
                  ) : group.hasPersonTargets ? (
                    " · учёт не ответил, сумма уточнится при синке"
                  ) : null}
                </>
              )}
            </span>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !parsedInputs.valid}
              onClick={() => decideMutation.mutate(buildCustomDecision(group, parsedInputs.values, note, opened ?? group))}
            >
              Применить решение
            </Button>
          </div>
        </div>
      )}
    </article>
  );
}
