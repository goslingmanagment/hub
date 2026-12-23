import type { WbLedgerQuestion } from "@agency_hub_core/shared";
import { z } from "zod";

import { list, micros, millsOf } from "./ledger-answers.ts";

/** The open questions «whose is this sale» in the ledger's answer (GET /v1/questions). The read is ledger-questions.ts, Workboard's row kinds/ledgerQuestion.ts. */

/** A text the ledger may leave out or null, trimmed. */
const text = z.string().nullish().transform((value) => value?.trim() ?? "");
/** An id or a reference the ledger may write as a number. */
const ref = z.union([z.string(), z.number()]).nullish().transform((value) => (value === null || value === undefined ? "" : String(value).trim()));
const integerId = z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/).transform(Number)]);

/** One question, in the ledger's snake_case or in camelCase; absent optional fields are «not known». */
const ledgerQuestion = z.object({
  id: integerId,
  page_label: text, pageLabel: text, page: text,
  fan_ref: ref, fanRef: ref,
  fan_name: text, fanName: text,
  transaction_ref: ref, transactionRef: ref,
  net_micros: micros.nullish(), netMicros: micros.nullish(),
  occurred_at: text, occurredAt: text,
  question: z.string(),
  asked_of: text, askedOf: text,
  who: text,
  asked_at: text, askedAt: text,
  source_link: text, sourceLink: text,
  note: text,
  status: text,
  created_at: text, createdAt: text,
});

export const ledgerQuestionsSchema = z.object({ questions: list(ledgerQuestion) });

type LedgerQuestion = z.output<typeof ledgerQuestion>;

/** An instant as ISO; null — empty or not a time. */
function instant(value: string): string | null {
  if (value === "") return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

/** A link the screen may open: http or https only. */
function webLink(value: string): string | null {
  if (value === "") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The questions by whom they wait for, the oldest first; the id of one whose time cannot be read in place of them. */
export function openQuestionsOf(questions: readonly LedgerQuestion[]): { owner: WbLedgerQuestion[]; chatters: WbLedgerQuestion[] } | { timeless: number } {
  const owner: WbLedgerQuestion[] = [];
  const chatters: WbLedgerQuestion[] = [];
  for (const raw of questions) {
    // Asked for the open ones; a closed one that still came is not waiting for anybody.
    if (raw.status !== "" && raw.status !== "open") continue;
    const question = questionOf(raw);
    // A question without the time it was asked is not the ledger's shape: «ждёт N дней» would be a guess.
    if (question === null) return { timeless: raw.id };
    // Anyone the ledger may name besides the chatters is the owner's to see: a question never silently disappears.
    ((raw.asked_of || raw.askedOf) === "chatters" ? chatters : owner).push(question);
  }
  const oldestFirst = (left: WbLedgerQuestion, right: WbLedgerQuestion) => left.askedAt.localeCompare(right.askedAt) || left.id - right.id;
  return { owner: owner.sort(oldestFirst), chatters: chatters.sort(oldestFirst) };
}

function questionOf(raw: LedgerQuestion): WbLedgerQuestion | null {
  const askedAt = instant(raw.asked_at || raw.askedAt) ?? instant(raw.created_at || raw.createdAt);
  if (askedAt === null) return null;
  const net = raw.net_micros ?? raw.netMicros ?? null;
  const fanRef = raw.fan_ref || raw.fanRef;
  const fanName = raw.fan_name || raw.fanName;
  const transactionRef = raw.transaction_ref || raw.transactionRef;
  return {
    id: raw.id,
    pageLabel: raw.page_label || raw.pageLabel || raw.page,
    fanRef: fanRef === "" ? null : fanRef,
    fanName: fanName === "" ? null : fanName,
    transactionRef: transactionRef === "" ? null : transactionRef,
    netMills: net === null ? null : millsOf(net),
    occurredAt: instant(raw.occurred_at || raw.occurredAt),
    question: raw.question.trim(),
    who: raw.who,
    askedAt,
    sourceLink: webLink(raw.source_link || raw.sourceLink),
    note: raw.note,
  };
}
