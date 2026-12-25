import type {
  ReversalDeductionEvent,
  ReversalDeductionQuote,
  ReversalDeductionTargetItem,
  ReversalDeductionsDecideBody,
  ReversalDeductionsQuoteBody,
} from "@agency_hub_core/contracts";
import {
  millsFromDollars,
  millsFromInteger,
  millsPercentOf,
  millsToDollarsNumber,
  millsToNumber,
  sumMills,
} from "@agency_hub_core/shared";
import { moscowDayOf } from "@agency_hub_core/look/moscow";

/**
 * Pure presentation and decision-building helpers for the owner's chargeback/refund
 * clawback card (shared by Workboard «Ждут вас → Чарджбэки» and `PayoutBrief`).
 * No React, no floating-point money math (uses `@agency_hub_core/shared` integer mills).
 */

export interface ChargebackTargetEntry {
  key: string;
  event: ReversalDeductionEvent;
  target: ReversalDeductionTargetItem;
}

export interface ChargebackGroup {
  key: string;
  pageLabel: string;
  modelName: string;
  platform: "onlyfans" | "fansly";
  kind: "chargeback" | "refund";
  fanLabel: string;
  /** Primary Moscow day of the group: person shift report date, else sale date. */
  reportDate: string | null;
  earliestSeenAt: string;
  events: ReversalDeductionEvent[];
  targets: ChargebackTargetEntry[];
  totalNetMills: number;
  totalMaxBaseMills: number;
  /** Sum of live Ledger `wantMills` across person targets when all person targets have quotes; null otherwise. */
  totalWantMills: number | null;
  hasPersonTargets: boolean;
  /** A person target has no Ledger quote: whether its day is paid is not known (the paid-day hint cannot show). */
  quoteMissing: boolean;
  hasPotTargets: boolean;
  /** Unique target display names (chatter names and pot names). */
  targetLabels: string[];
  anyDayPaid: boolean;
  paidByDocs: number[];
  anyPersonDeparted: boolean;
  /** Lowest/non-null cap reported by Ledger for a departed chatter in this group. */
  departedCapMills: number | null;
  totalPotDepartedShareMills: number;
  shiftComments: string[];
  customCodes: string[];
}

export function reversalTargetKey(reversalId: number, target: ReversalDeductionTargetItem): string {
  if (target.target === "person") {
    return `${reversalId}:person:${target.personCode ?? ""}:${target.reportDate ?? ""}`;
  }
  return `${reversalId}:pot:${target.potCode ?? ""}`;
}

export function reversalFanLabel(event: ReversalDeductionEvent): string {
  if (event.fanName && event.fanName.trim() !== "") return event.fanName.trim();
  if (event.fanUsername && event.fanUsername.trim() !== "") return `@${event.fanUsername.trim()}`;
  return "Фан";
}

export function reversalTargetLabel(target: ReversalDeductionTargetItem): string {
  if (target.target === "person") {
    return target.personName ?? target.personCode ?? "Чаттер";
  }
  return `Общак «${target.potName ?? target.potCode ?? "без названия"}»`;
}

function groupDayKey(event: ReversalDeductionEvent): { key: string; reportDate: string | null } {
  const personTarget = event.targets.find((t) => t.target === "person" && t.reportDate !== null);
  if (personTarget?.reportDate) {
    return { key: `shift:${personTarget.reportDate}`, reportDate: personTarget.reportDate };
  }
  const potTarget = event.targets.find((t) => t.target === "pot");
  const saleDay = moscowDayOf(event.saleOccurredAt);
  if (potTarget) {
    return { key: `pot:${potTarget.potCode ?? ""}:${saleDay}`, reportDate: saleDay };
  }
  return { key: `day:${saleDay}`, reportDate: saleDay };
}

function sumIntMills(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return millsToNumber(sumMills(values.map((value) => millsFromInteger(value))));
}

/**
 * Collapses pending reversal events by `(page, fan, shift/pot-day)` so e.g. 7 chargebacks of one fan
 * in a single shift render as one grouped decision card with an expandable per-sale breakdown.
 */
export function groupChargebackEvents(events: readonly ReversalDeductionEvent[]): ChargebackGroup[] {
  const buckets = new Map<string, { reportDate: string | null; events: ReversalDeductionEvent[] }>();
  for (const event of events) {
    const fanKey = event.fanRef ?? event.fanName ?? event.fanUsername ?? `tx:${event.transactionId}`;
    const day = groupDayKey(event);
    const key = `${event.pageLabel}|${fanKey}|${day.key}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.events.push(event);
    } else {
      buckets.set(key, { reportDate: day.reportDate, events: [event] });
    }
  }

  const groups: ChargebackGroup[] = [];
  for (const [key, bucket] of buckets) {
    const sorted = [...bucket.events].sort(
      (a, b) => a.saleOccurredAt.localeCompare(b.saleOccurredAt) || a.reversalId - b.reversalId,
    );
    const first = sorted[0]!;
    const targets: ChargebackTargetEntry[] = [];
    const targetLabels = new Set<string>();
    const paidDocs = new Set<number>();
    const comments = new Set<string>();
    const customCodes = new Set<string>();
    let earliestSeenAt = first.firstSeenAt;
    let hasPersonTargets = false;
    let hasPotTargets = false;
    let anyDayPaid = false;
    let anyPersonDeparted = false;
    let departedCapMills: number | null = null;
    let allPersonQuoted = true;
    let allPersonWantAtMax = true;
    const wantParts: number[] = [];
    const potDepartedParts: number[] = [];

    for (const event of sorted) {
      if (event.firstSeenAt < earliestSeenAt) earliestSeenAt = event.firstSeenAt;
      if (event.customOrderCode) customCodes.add(event.customOrderCode);
      for (const target of event.targets) {
        targets.push({ key: reversalTargetKey(event.reversalId, target), event, target });
        targetLabels.add(reversalTargetLabel(target));
        if (target.shiftComment && target.shiftComment.trim() !== "") {
          comments.add(target.shiftComment.trim());
        }
        if (target.target === "person") {
          hasPersonTargets = true;
          if (target.personDeparted || target.quote?.departed) {
            anyPersonDeparted = true;
          }
          if (target.quote) {
            // «Вычесть» takes the whole base: a quote of a decided event at another base says nothing of its amount.
            if (serverQuotedBaseMills(event, target) === target.maxBaseMills) {
              wantParts.push(target.quote.wantMills);
            } else {
              allPersonWantAtMax = false;
            }
            if (target.quote.dayPaid) {
              anyDayPaid = true;
              for (const doc of target.quote.paidByDocs) paidDocs.add(doc);
            }
            if (target.quote.capMills !== null) {
              departedCapMills = departedCapMills === null
                ? target.quote.capMills
                : Math.min(departedCapMills, target.quote.capMills);
            }
          } else {
            allPersonQuoted = false;
          }
        } else {
          hasPotTargets = true;
          if (target.departedShareMills > 0) {
            potDepartedParts.push(target.departedShareMills);
          }
        }
      }
    }

    const totalWantMills = hasPersonTargets && allPersonQuoted && allPersonWantAtMax && wantParts.length > 0
      ? sumIntMills(wantParts)
      : null;

    groups.push({
      key,
      pageLabel: first.pageLabel,
      modelName: first.modelName,
      platform: first.platform,
      kind: sorted.some((e) => e.kind === "chargeback") ? "chargeback" : "refund",
      fanLabel: reversalFanLabel(first),
      reportDate: bucket.reportDate,
      earliestSeenAt,
      events: sorted,
      targets,
      totalNetMills: sumIntMills(sorted.map((e) => e.saleNetMills)),
      totalMaxBaseMills: sumIntMills(targets.map((entry) => entry.target.maxBaseMills)),
      totalWantMills,
      hasPersonTargets,
      quoteMissing: hasPersonTargets && !allPersonQuoted,
      hasPotTargets,
      targetLabels: [...targetLabels],
      anyDayPaid,
      paidByDocs: [...paidDocs].sort((a, b) => a - b),
      anyPersonDeparted,
      departedCapMills,
      totalPotDepartedShareMills: sumIntMills(potDepartedParts),
      shiftComments: [...comments],
      customCodes: [...customCodes],
    });
  }

  return groups.sort((a, b) => a.earliestSeenAt.localeCompare(b.earliestSeenAt) || a.key.localeCompare(b.key));
}

/** The event as the card showed it (`contentHash`); nothing, when it was not read of Workboard's rows. */
const seenOf = (event: ReversalDeductionEvent) => (event.contentHash === undefined ? {} : { expectedContentHash: event.contentHash });

export function buildFullDeductDecision(group: ChargebackGroup, note?: string): ReversalDeductionsDecideBody {
  const trimmedNote = note?.trim();
  return {
    decisions: group.events.map((event) => {
      const actionableTargets = event.targets.filter((target) => target.maxBaseMills > 0);
      if (actionableTargets.length === 0) {
        return { reversalId: event.reversalId, mode: "agency" as const, ...seenOf(event) };
      }
      return {
        reversalId: event.reversalId,
        ...seenOf(event),
        mode: "deduct" as const,
        targets: actionableTargets.map((target) => ({
          target: target.target,
          ...(target.target === "person"
            ? { personCode: target.personCode!, ...(target.reportDate ? { reportDate: target.reportDate } : {}) }
            : { potCode: target.potCode! }),
          baseMills: target.maxBaseMills,
          expectedCountedBaseMills: target.countedBaseMills,
        })),
      };
    }),
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };
}

export function buildAgencyDecision(group: ChargebackGroup, note?: string): ReversalDeductionsDecideBody {
  const trimmedNote = note?.trim();
  return {
    decisions: group.events.map((event) => ({
      reversalId: event.reversalId,
      mode: "agency" as const,
      ...seenOf(event),
    })),
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };
}

/** `opened` — the chargeback the editor opened on: the amounts were typed for it. */
export function buildCustomDecision(
  group: ChargebackGroup,
  baseByTargetKey: Readonly<Record<string, number>>,
  note?: string,
  opened: ChargebackGroup = group,
): ReversalDeductionsDecideBody {
  const trimmedNote = note?.trim();
  return {
    decisions: group.events.map((event) => {
      const seen = seenOf(opened.events.find((one) => one.reversalId === event.reversalId) ?? event);
      const chosen = event.targets.map((target) => {
        const key = reversalTargetKey(event.reversalId, target);
        const raw = baseByTargetKey[key];
        const baseMills = raw === undefined ? target.maxBaseMills : Math.max(0, Math.min(target.maxBaseMills, raw));
        return { target, baseMills };
      });
      const positive = chosen.filter((item) => item.baseMills > 0);
      if (positive.length === 0) {
        return { reversalId: event.reversalId, mode: "agency" as const, ...seen };
      }
      return {
        reversalId: event.reversalId,
        ...seen,
        mode: "deduct" as const,
        targets: chosen.map(({ target, baseMills }) => ({
          target: target.target,
          ...(target.target === "person"
            ? { personCode: target.personCode!, ...(target.reportDate ? { reportDate: target.reportDate } : {}) }
            : { potCode: target.potCode! }),
          baseMills,
          expectedCountedBaseMills: target.countedBaseMills,
        })),
      };
    }),
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };
}

/** Builds a read-only quote request for person targets in the partial editor (only valid slugs). */
export function buildPartialQuoteRequest(
  group: ChargebackGroup,
  baseByTargetKey: Readonly<Record<string, number>>,
): ReversalDeductionsQuoteBody["items"] {
  const items: ReversalDeductionsQuoteBody["items"] = [];
  for (const { key, event, target } of group.targets) {
    if (target.target !== "person" || !target.personCode || !target.reportDate) continue;
    const baseMills = baseByTargetKey[key] ?? target.maxBaseMills;
    items.push({
      transactionId: event.transactionId,
      person: target.personCode,
      reportDate: target.reportDate,
      modelSlug: event.modelSlug,
      baseMills: Math.max(0, Math.min(target.maxBaseMills, baseMills)),
    });
  }
  return items;
}

export function halfBaseMills(maxBaseMills: number): number {
  return millsToNumber(millsPercentOf(maxBaseMills, 50));
}

/** Dollars for an input: cents, or a third digit when the mills have one (never rounded above the base). */
export function formatDollarInput(mills: number): string {
  return mills % 10 === 0 ? millsToDollarsNumber(mills).toFixed(2) : millsToDollarsNumber(mills).toFixed(3);
}

/** Parses a user-entered dollar string into integer mills within `[0, maxBaseMills]`. */
export function parseDollarInputToMills(raw: string, maxBaseMills: number): { mills: number | null; error: string | null } {
  const normalized = raw.trim().replace(",", ".");
  if (normalized === "") return { mills: 0, error: null };
  if (!/^\d+(?:\.\d{1,3})?$/.test(normalized)) {
    return { mills: null, error: "Введите сумму в долларах (например 25.00)" };
  }
  try {
    const parsed = millsToNumber(millsFromDollars(normalized));
    if (parsed < 0) return { mills: null, error: "Сумма не может быть отрицательной" };
    if (parsed > maxBaseMills) {
      return { mills: null, error: `Не больше базы ${formatDollarInput(maxBaseMills)}` };
    }
    return { mills: parsed, error: null };
  } catch {
    return { mills: null, error: "Некорректная сумма" };
  }
}

export function quoteLookupKey(transactionId: number, personCode: string, reportDate: string): string {
  return `${transactionId}|${personCode}|${reportDate}`;
}

/** A live quote's key: the target and the base it was counted for (a quote of another base is not this one's). */
export function liveQuoteKey(transactionId: number, personCode: string, reportDate: string, baseMills: number): string {
  return `${quoteLookupKey(transactionId, personCode, reportDate)}|${baseMills}`;
}

/** The base Hub's queue quoted a target at: a decided event's active base, else the whole base. */
export function serverQuotedBaseMills(
  event: Pick<ReversalDeductionEvent, "pending">,
  target: Pick<ReversalDeductionTargetItem, "activeBaseMills" | "maxBaseMills">,
): number {
  return !event.pending && target.activeBaseMills !== null ? target.activeBaseMills : target.maxBaseMills;
}

/**
 * The quote of a person target for the chosen base: the live one counted for exactly that base, else the queue's own
 * when it was counted for the same base; null — not counted yet (never a stale amount of another base).
 */
export function effectiveTargetQuote(
  entry: ChargebackTargetEntry,
  liveQuotes: ReadonlyMap<string, ReversalDeductionQuote>,
  chosenBaseMills: number,
): ReversalDeductionQuote | null {
  if (entry.target.target !== "person" || !entry.target.personCode || !entry.target.reportDate) return null;
  const live = liveQuotes.get(liveQuoteKey(entry.event.transactionId, entry.target.personCode, entry.target.reportDate, chosenBaseMills));
  if (live !== undefined) return live;
  return chosenBaseMills === serverQuotedBaseMills(entry.event, entry.target) ? entry.target.quote : null;
}
