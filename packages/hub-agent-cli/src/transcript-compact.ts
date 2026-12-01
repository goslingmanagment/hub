import type { AgentThreadMessagesResponse } from "@agency_hub_core/contracts";
import { millsToDollarsNumber } from "@agency_hub_core/shared";

/**
 * `hub transcript --compact [--around <instant>]`: a chat around one moment (a sale) small enough to read whole.
 *
 * Client-side only: the hub answers the same `agentThreadMessages` as without the flag, and the command still prints
 * ONE document. `--around` is a window of `--before-hours` before and `--after-hours` after the instant, sent as the
 * usual `from`/`to`; `--compact` keeps of each message only fields the contract's message has (`agentMessageSchema`),
 * its text cut, and keeps the answer's `conclusion` whole and its `delivery` cursor and count: `blockers` and exit 3
 * under `--fail-on-partial` are the full transcript's, and `truncated` says another page waits.
 *
 * Kept apart from commands.ts, pure, so it is tested on its own (tests/hub-agent-cli-transcript-compact.test.ts); the
 * command reads and checks the flags.
 */

export const TRANSCRIPT_AROUND_BEFORE_HOURS = { default: 6, min: 1, max: 72 } as const;
export const TRANSCRIPT_AROUND_AFTER_HOURS = { default: 1, min: 0, max: 72 } as const;
/** A compact message's text, at most this many Unicode code points (the cut one ends with «…»). */
export const TRANSCRIPT_COMPACT_TEXT_MAX = 160;

const HOUR_MS = 3_600_000;
const MOSCOW_OFFSET_MS = 3 * HOUR_MS;

/** The half-open window [around − before, around + after) as the hub takes it. */
export function transcriptAroundWindow(aroundMs: number, beforeHours: number, afterHours: number): { from: string; to: string } {
  return {
    from: new Date(aroundMs - beforeHours * HOUR_MS).toISOString(),
    to: new Date(aroundMs + afterHours * HOUR_MS).toISOString(),
  };
}

/** Moscow wall time of an instant, `YYYY-MM-DD HH:MM:SS` (Moscow keeps UTC+3 all year). */
export function moscowTime(iso: string): string {
  return new Date(Date.parse(iso) + MOSCOW_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
}

/** A text on one line, whitespace runs as one space, at most TRANSCRIPT_COMPACT_TEXT_MAX code points. */
export function compactText(text: string | null): string | null {
  if (text === null) return null;
  const points = [...text.replace(/\s+/gu, " ").trim()];
  return points.length <= TRANSCRIPT_COMPACT_TEXT_MAX ? points.join("") : `${points.slice(0, TRANSCRIPT_COMPACT_TEXT_MAX - 1).join("")}…`;
}

type Message = AgentThreadMessagesResponse["items"][number];

function compactMessage(message: Message) {
  return {
    ref: message.messageRef,
    at: message.occurredAt,
    atMsk: message.occurredAt === null ? null : moscowTime(message.occurredAt),
    role: message.senderRole,
    direction: message.direction,
    text: compactText(message.textPlain),
    priceUsd: message.priceMills === null ? null : millsToDollarsNumber(message.priceMills),
    tipUsd: message.tipAmountMills === null ? null : millsToDollarsNumber(message.tipAmountMills),
    mediaCount: message.mediaCount,
    deleted: message.deletedAt !== null,
    isOpened: message.isOpened,
  };
}

/** The compact document of one transcript answer (see the header). */
export function compactTranscript(data: AgentThreadMessagesResponse) {
  const truncated = data.delivery.nextCursor !== null;
  return {
    window: data.window,
    returned: data.items.length,
    truncated,
    hint: (truncated
      ? "More messages in this window: repeat with --cursor <delivery.nextCursor> (and no window flags), or narrow the window. "
      : "")
      + `Texts are cut to ${TRANSCRIPT_COMPACT_TEXT_MAX} characters; a whole message is in the transcript without --compact.`,
    items: data.items.map(compactMessage),
    delivery: { nextCursor: data.delivery.nextCursor, matchedInScope: data.delivery.matchedInScope },
    conclusion: data.conclusion,
  };
}
