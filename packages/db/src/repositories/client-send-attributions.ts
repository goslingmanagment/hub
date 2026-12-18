import { sql } from "drizzle-orm";
import { moscowDayOfMs } from "@agency_hub_core/shared";

import type { Database } from "../client.ts";
import { markShiftBookDirtyDays } from "./shift-book.ts";

// Who sent each outgoing message (send-attribution-v1, 0286; Fansly and how
// the text was written, 0305): raw SQL over client_send_attributions, like the
// other client_* repositories. The route (apps/runtime
// services/client-send-attributions.ts) decides who may report and for which
// page, and journals each fact first; this file only records, first report wins.

/**
 * A send recorded this long after it was made is late: the work it belongs to may be one the shift-rows job no longer
 * rewrites (a piece begun SHIFT_BOOK_FROZEN_HOURS ago), so its days are marked for the shift book. A day, not less: a
 * piece the send lies in may have begun most of a day before it.
 */
export const LATE_SEND_MS = 24 * 3_600_000;

/** The clients that observe a send and report it; the table's CHECK lists the same. */
export const CLIENT_SEND_ATTRIBUTION_STORED_SOURCES = ["chatspace-extension", "fansly-extension"] as const;
export type ClientSendAttributionStoredSource = (typeof CLIENT_SEND_ATTRIBUTION_STORED_SOURCES)[number];

/** How the text was written; the table's CHECK lists the same (0305). */
export const CLIENT_SEND_ATTRIBUTION_STORED_COMPOSED_WITH = ["hand", "reply", "fix", "hi", "ping", "coach", "unknown"] as const;
export type ClientSendAttributionStoredComposedWith = (typeof CLIENT_SEND_ATTRIBUTION_STORED_COMPOSED_WITH)[number];

export interface ClientSendAttributionFactInput {
  platformMessageId: string;
  fanRef: string;
  /** A platform whose chats have ids of their own (Fansly's group); null where the chat is the fan. */
  conversationRef: string | null;
  observedAt: Date;
  priced: boolean;
  withMedia: boolean;
  /** Null from a client that does not say. */
  composedWith: ClientSendAttributionStoredComposedWith | null;
  edited: boolean | null;
  /** The fact's row in `observations`, journaled before this one. */
  observationId: number;
}

export interface ClientSendAttributionInput {
  platform: string;
  pageId: number;
  /** The hub's user of the token that reported, never a client's field. */
  userId: number;
  source: ClientSendAttributionStoredSource;
  clientVersion: string | null;
  facts: readonly ClientSendAttributionFactInput[];
}

/**
 * - `recorded`: this report wrote the row.
 * - `duplicate`: the row was there already, with this user and this fan: a repeat.
 * - `conflict`: the row was there already, with another user or another fan.
 *   The first report stands; nothing changed.
 */
export type ClientSendAttributionRecordOutcome = "recorded" | "duplicate" | "conflict";

export interface ClientSendAttributionRecordResult {
  platformMessageId: string;
  outcome: ClientSendAttributionRecordOutcome;
}

/**
 * Records one batch of facts of one page under one user, in one transaction,
 * and answers each fact in the order given. A message id named twice in the
 * batch is recorded once: its first fact is the report, the later ones read
 * as a repeat of it or a conflict with it.
 */
export async function recordClientSendAttributions(
  db: Database,
  input: ClientSendAttributionInput,
): Promise<ClientSendAttributionRecordResult[]> {
  if (input.facts.length === 0) return [];
  const first = new Map<string, ClientSendAttributionFactInput>();
  for (const fact of input.facts) {
    if (!first.has(fact.platformMessageId)) first.set(fact.platformMessageId, fact);
  }
  const unique = [...first.values()];

  return db.transaction(async (transaction) => {
    const tx = transaction as unknown as Database;
    const inserted = await tx.execute<{ platform_message_id: string; observed_at: Date | string }>(sql`
      insert into client_send_attributions (
        platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source,
        priced, with_media, observed_at, client_version, composed_with, edited, observation_id
      )
      select ${input.platform}, ${input.pageId}, f.platform_message_id, f.fan_ref, f.conversation_ref,
        ${input.userId}, ${input.source}, f.priced, f.with_media, f.observed_at, ${input.clientVersion},
        f.composed_with, f.edited, f.observation_id
      from unnest(
        ${sql.param(unique.map((fact) => fact.platformMessageId))}::text[],
        ${sql.param(unique.map((fact) => fact.fanRef))}::text[],
        ${sql.param(unique.map((fact) => fact.conversationRef))}::text[],
        ${sql.param(unique.map((fact) => fact.priced))}::boolean[],
        ${sql.param(unique.map((fact) => fact.withMedia))}::boolean[],
        ${sql.param(unique.map((fact) => fact.observedAt.toISOString()))}::timestamptz[],
        ${sql.param(unique.map((fact) => fact.composedWith))}::text[],
        ${sql.param(unique.map((fact) => fact.edited))}::boolean[],
        ${sql.param(unique.map((fact) => String(fact.observationId)))}::bigint[]
      ) with ordinality as f(platform_message_id, fan_ref, conversation_ref, priced, with_media, observed_at,
        composed_with, edited, observation_id, ord)
      order by f.ord
      on conflict (platform, page_id, platform_message_id) do nothing
      returning platform_message_id, observed_at`);
    const written = new Set(inserted.rows.map((row) => row.platform_message_id));
    // A send that arrives late (a day or more after it was made) moves the work of an old day: the shift book computes
    // that day of the person live from now on (a send counts within its piece and the hour around it).
    const lateBefore = Date.now() - LATE_SEND_MS;
    const lateDays = inserted.rows.flatMap((row) => {
      const at = new Date(row.observed_at).getTime();
      return at < lateBefore ? [at - 2 * 3_600_000, at, at + 3_600_000].map(moscowDayOfMs) : [];
    });
    if (lateDays.length > 0) await markShiftBookDirtyDays(tx, lateDays, "late send", { userId: input.userId });

    const stored = await tx.execute<{ platform_message_id: string; user_id: string | number; fan_ref: string; conversation_ref: string | null }>(sql`
      select platform_message_id, user_id, fan_ref, conversation_ref
      from client_send_attributions
      where platform = ${input.platform} and page_id = ${input.pageId}
        and platform_message_id = any(${sql.param(unique.map((fact) => fact.platformMessageId))}::text[])`);
    const rows = new Map(stored.rows.map((row) => [row.platform_message_id, row]));

    const answered = new Set<string>();
    return input.facts.map((fact): ClientSendAttributionRecordResult => {
      const id = fact.platformMessageId;
      const firstTime = !answered.has(id);
      answered.add(id);
      if (firstTime && written.has(id)) return { platformMessageId: id, outcome: "recorded" };
      const row = rows.get(id);
      const same = row !== undefined
        && Number(row.user_id) === input.userId
        && row.fan_ref === fact.fanRef
        && row.conversation_ref === fact.conversationRef;
      return { platformMessageId: id, outcome: same ? "duplicate" : "conflict" };
    });
  });
}

export interface ClientMessageAuthorRow {
  platformMessageId: string;
  userId: number;
  username: string;
  composedWith: string | null;
  edited: boolean | null;
  observedAt: Date;
}

/**
 * The authors of one fan's outgoing messages on a page (message-authors-v1), the latest observed first. The
 * (page_id, fan_ref) index serves it; a deleted user still names their messages.
 */
export async function listClientMessageAuthors(
  db: Database,
  input: { pageId: number; fanRef: string; limit: number },
): Promise<ClientMessageAuthorRow[]> {
  const result = await db.execute<{
    platform_message_id: string; user_id: string | number; username: string;
    composed_with: string | null; edited: boolean | null; observed_at: Date | string;
  }>(sql`
    select a.platform_message_id, a.user_id, u.username, a.composed_with, a.edited, a.observed_at
    from client_send_attributions a
    join users u on u.id = a.user_id
    where a.page_id = ${input.pageId} and a.fan_ref = ${input.fanRef}
    order by a.observed_at desc, a.platform_message_id desc
    limit ${input.limit}`);
  return result.rows.map((row) => ({
    platformMessageId: row.platform_message_id,
    userId: Number(row.user_id),
    username: row.username,
    composedWith: row.composed_with,
    edited: row.edited,
    observedAt: new Date(row.observed_at),
  }));
}
