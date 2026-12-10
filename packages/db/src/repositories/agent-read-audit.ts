import type { Database } from "../client.ts";
import { agentReadAudit } from "../schema.ts";

/**
 * The append-only record of what the Agent Read Plane served.
 *
 * This is not decorative: the owner's acceptance of a machine principal reading
 * verbatim transcripts rests on every such read leaving a row. Which is exactly
 * why the row must never become a second copy of the material.
 *
 * **`requestSummary` carries NO free-form text.** The house sink allowlist
 * (`docs/error-handling.md`) admits bounded structured facts only, and a request
 * summary is a sink like any other: a search string enters as `{qSha256, qLength}`,
 * a hydration reason as `{reasonSha256, reasonLength}`. That is enough to prove two
 * requests were the same and to bound their size, and not enough to reconstruct
 * what a person typed. The allowlist below is enforced at WRITE time and throws
 * rather than silently dropping — a summary that quietly lost its field would make
 * the audit trail a lie.
 */

export type AgentReadAuditRow = typeof agentReadAudit.$inferSelect;

export type AgentReadAuditSummaryValue = string | number | boolean | null;

/** The semantic shapes a summary value may take. */
export type AgentReadAuditSummaryShape = "sha256" | "count" | "identifier" | "flag" | "instant";

/**
 * Every key a request summary may carry, WITH the shape its value must take.
 *
 * A key allowlist alone is not enough: `{qSha256: "did rick pay for the custom"}`
 * satisfies any name check while smuggling the very text the digest exists to
 * avoid, and `{qLength: "secret"}` does the same through a numeric-sounding name.
 * So each key declares its shape and the value is validated against THAT — a
 * digest is 64 lowercase hex characters, a count is a non-negative integer.
 *
 * Widening this map is a deliberate review step: the value must be a digest, a
 * count, an instant, a flag or a closed identifier — never something a human
 * wrote.
 */
export const AGENT_READ_AUDIT_SUMMARY_SHAPES = {
  /** sha256 of the search string; proves repetition without storing the string. */
  qSha256: "sha256",
  qLength: "count",
  /** sha256 of a hydration request's free-text reason, plus its length. */
  reasonSha256: "sha256",
  reasonLength: "count",
  /** Bounded request/response shape facts. */
  limit: "count",
  returned: "count",
  cappedBy: "identifier",
  cursorConsumed: "flag",
  windowFrom: "instant",
  windowTo: "instant",
  /** Closed identifiers from our own vocabularies. */
  datasetRef: "identifier",
  observationKind: "identifier",
  platform: "identifier",
  planeMode: "identifier",
  /** An auto-approved hydration names its author, the policy
   *  version that authorized it, the calls it RESERVED and the UTC budget day
   *  it drew them from — the four facts needed to audit a delegated spend. */
  decisionSource: "identifier",
  policyVersion: "count",
  maxCalls: "count",
  budgetDate: "instant",
  /** The Sync Engine's history requests: which request (its public uuid ref),
   *  what came of the call, how many fans it named and its depth kind. */
  requestRef: "identifier",
  disposition: "identifier",
  fans: "count",
  depthKind: "identifier",
  /** Publications an agent drafts: which one, its kind, how many files, and
   *  the digest and length of its text (never the text). */
  publicationId: "count",
  publicationKind: "identifier",
  mediaCount: "count",
  textSha256: "sha256",
  textLength: "count",
  /** A file an agent uploaded for a draft (0323): its id, the digest and
   *  size of its bytes, and whether they were new to the model. */
  fileId: "count",
  fileSha256: "sha256",
  byteSize: "count",
  created: "flag",
  /** An agent's approval on the owner's word (0323): how many it asked, how many went. */
  asked: "count",
  approved: "count",
  /** An agent's lookup before an upload: of the files it asked about (`asked`), how many Hub
   *  holds, and whether it asked Hub to keep them (their 7 days start again). */
  held: "count",
  keep: "flag",
  /** Fan queues (0333): which queue, the digest of its rule or list (never the list), its new status. */
  queueId: "count",
  ruleSha256: "sha256",
  queueStatus: "identifier",
  /** An agent's withdrawal of a post (withdraw:publications, owner 2026-11-11): its
   *  outcome (`accepted`, `refused`, …) and the code its reason starts with
   *  (`too_close_to_publish_time`) — Hub's own vocabulary, never the error text
   *  some reasons carry after it. */
  outcome: "identifier",
  reasonCode: "identifier",
  /** Any post of a page by the platform's id (owner 2026-11-11): the platform's
   *  post id (digits), whether Hub answered from the command it already held,
   *  and the key's deletions over the last 24 hours. A deletion's reason enters
   *  as `reasonSha256`/`reasonLength`; its words go to the owner's audit only. */
  postRef: "identifier",
  repeat: "flag",
  dailyUsed: "count",
  /** An agent's look at its page's media (look:media, owner 2026-11-11): which look,
   *  the platform's post id and which of its files, what was fetched (`sprite`,
   *  `cover`, `image`), the look's status, whether it was a cached answer and how
   *  many frames it holds — ids and Hub's own words, never a URL. A failure's
   *  code goes in `reasonCode`. */
  lookId: "count",
  attachmentIndex: "count",
  mediaVariant: "identifier",
  lookStatus: "identifier",
  cached: "flag",
  frameCount: "count",
  /** A look of a published post or a vault file (0372): the file it named, where its
   *  image came from (`schedule_read`, `post_read`, `vault_read`) and the requests it sent. */
  mediaRef: "identifier",
  lookSource: "identifier",
  requestsSent: "count",
  /** Matters (write:matters, package D): which matter. Its key and words stay in the matter's own history. */
  matterId: "count",
  /** «Состояние» (write:system_state, package P): which reporter, how many routines or copies it sent, how many it retired. */
  reporter: "identifier",
  routines: "count",
  copies: "count",
  retired: "count",
  /** The people registry (0384): an agent's proposal about a person (its id), and whether the
   *  people feed carried pay terms (read:pay_terms). */
  proposalId: "count",
  payTerms: "flag",
  /** Agent reports (write:reports, package O): which page and its version after the publish. The body
   *  enters as `textSha256`/`textLength` (its UTF-8 bytes), never its words. */
  reportSlug: "identifier",
  /** The shift report «со слов» (write:shift_reports, package F): which shift, which version a hand-in made. Words and
   *  amounts stay in the report itself. */
  shiftId: "count",
  reportVersion: "count",
  /** «Кто этот ключ» (0396): the key a service asked about (its id; null — no such key), and the answer in
   *  `outcome` (`active`, `inactive`). */
  subjectKeyId: "count",
  /** A vault album's price before «да» (8-docs 2026-11-12-of-vault-album): how many files it priced
   *  (`mediaCount`), the price in OnlyFansAPI credits, whether the album was `found`, `new` or only
   *  `similar` titles exist, and whether Hub asked for a fresh walk of the page's albums. */
  credits: "count",
  albumKind: "identifier",
  walkRequested: "flag",
  /** Заказ кастома (write:customs, package I): which order. Its card and history stay in the order. */
  customOrderId: "count",
  /** Заявки (write:shift_reports, package G): which claim an answer «со слов» was for; the answer in `outcome`. */
  claimId: "count",
  /** «Чья продажа» «со слов» (write:shift_reports, review R2b-3): the decision and the question written; the kind in `outcome`. */
  decisionId: "count",
  questionId: "count",
  /** Gengar's check of a handed-in report (review:shift_reports, package R): which candidate; the answer in `outcome`. */
  candidateId: "count",
  /** A Fansly vault album renamed by an agent (0451): the album (Fansly's id), the write command that carries it;
   *  the new title enters as `textSha256`/`textLength`, its words go to the owner's audit only. */
  albumRef: "identifier",
  commandId: "count",
  /** A change of a Fansly page's face (page management, 0463): the set and the change named, how many changes the set
   *  holds, the set's revision as shown (its sha256); a resolve's answer in `outcome`. Never the texts. */
  pageChangeSetId: "count",
  pageChangeId: "count",
  changeCount: "count",
  setSha256: "sha256",
} as const satisfies Record<string, AgentReadAuditSummaryShape>;

export type AgentReadAuditSummaryKey = keyof typeof AGENT_READ_AUDIT_SUMMARY_SHAPES;

export type AgentReadAuditSummary = Partial<
  Record<AgentReadAuditSummaryKey, AgentReadAuditSummaryValue>
>;

const SHAPE_BY_KEY: ReadonlyMap<string, AgentReadAuditSummaryShape> = new Map(
  Object.entries(AGENT_READ_AUDIT_SUMMARY_SHAPES as Record<string, AgentReadAuditSummaryShape>),
);

/** Lowercase hex sha256 and nothing else. */
const SHA256_HEX = /^[0-9a-f]{64}$/;
/**
 * A closed identifier: no whitespace, bounded length. Free-form prose cannot pass
 * this even when aimed at an identifier-shaped key.
 */
const IDENTIFIER = /^[A-Za-z0-9_:.-]{1,64}$/;
/** ISO-8601 instant, as produced by `Date#toISOString`. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

export class AgentReadAuditSummaryError extends Error {}

/**
 * Validates a summary before it reaches the database. Throws (never trims, never
 * drops) so a caller that tried to log user text fails loudly in tests instead of
 * shipping a redaction hole.
 */
export function assertAgentReadAuditSummary(
  summary: Record<string, unknown>,
): asserts summary is AgentReadAuditSummary {
  for (const [key, value] of Object.entries(summary)) {
    const shape = SHAPE_BY_KEY.get(key);
    if (shape === undefined) {
      throw new AgentReadAuditSummaryError(
        `agent_read_audit.request_summary does not allow the key "${key}"`,
      );
    }
    // `null` means "not applicable to this request" for every shape.
    if (value === null) {
      continue;
    }
    assertSummaryValueShape(key, shape, value);
  }
}

function assertSummaryValueShape(key: string, shape: AgentReadAuditSummaryShape, value: unknown) {
  const reject = (expected: string): never => {
    throw new AgentReadAuditSummaryError(
      `agent_read_audit.request_summary."${key}" must be ${expected}; free-form text never`
        + " crosses this boundary",
    );
  };

  switch (shape) {
    case "sha256":
      if (typeof value !== "string" || !SHA256_HEX.test(value)) {
        return reject("a lowercase hex sha256 digest (64 characters)");
      }
      return;
    case "count":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        return reject("a non-negative integer");
      }
      return;
    case "flag":
      if (typeof value !== "boolean") {
        return reject("a boolean");
      }
      return;
    case "instant":
      if (typeof value !== "string" || !ISO_INSTANT.test(value)) {
        return reject("an ISO-8601 instant");
      }
      return;
    case "identifier":
      if (typeof value !== "string" || !IDENTIFIER.test(value)) {
        return reject("a bounded identifier (no whitespace, at most 64 characters)");
      }
      return;
  }
}

export interface InsertAgentReadAuditInput {
  /** Present for agent-key operations; null for owner-session ones. */
  agentKeyId?: number | null;
  /** Present for owner-session operations (#9b, #13); null for agent-key ones. */
  sessionUserId?: number | null;
  operation: string;
  pageIds: number[];
  /** True when the response carried verbatim fan/model text. */
  verbatimText: boolean;
  requestSummary?: Record<string, unknown>;
  occurredAt?: Date;
}

/** Appends one audit row. Never updates, never deletes — the table is a journal. */
export async function insertAgentReadAudit(
  db: Database,
  input: InsertAgentReadAuditInput,
): Promise<AgentReadAuditRow> {
  const summary = input.requestSummary ?? {};
  assertAgentReadAuditSummary(summary);

  // EXACTLY ONE principal (the table CHECK says the same). Both set would claim a
  // machine and a human authored one read: it inflates the #9b per-session count
  // and attributes an agent's read to a person.
  const agentKeyId = input.agentKeyId ?? null;
  const sessionUserId = input.sessionUserId ?? null;
  if (agentKeyId === null && sessionUserId === null) {
    throw new AgentReadAuditSummaryError(
      "agent_read_audit needs a principal: an agent key or a session user",
    );
  }
  if (agentKeyId !== null && sessionUserId !== null) {
    throw new AgentReadAuditSummaryError(
      "agent_read_audit takes exactly one principal: an agent key or a session user, never both",
    );
  }

  const [row] = await db
    .insert(agentReadAudit)
    .values({
      agentKeyId,
      sessionUserId,
      operation: input.operation,
      pageIds: input.pageIds,
      verbatimText: input.verbatimText,
      requestSummary: summary as Record<string, AgentReadAuditSummaryValue>,
      ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
    })
    .returning();

  if (!row) {
    throw new Error("insertAgentReadAudit returned no row");
  }
  return row;
}
