import { z } from "zod";

import { errorResponseSchema, isoDateTime, isoTimestamp } from "./primitives.ts";

// Connection diagnostics: why an employee's computer loses Hub or OnlyMonster's photos. ChatGoose Doctor, a portable
// program opened with a one-off ticket, asks `diagSession` what to check and sends what it found to
// `diagReportSubmit`. The report describes itself: a new check needs no change here, only a name of the right shape.

/** What the report's text may hold is decided per string here (`connectivityTextProblem`); its size, by the route. */
const name = (max: number) => z.string().regex(new RegExp(`^[a-z][a-z0-9_]{1,${max - 1}}$`));
const text = (max: number) => z.string().max(max);
/** A field's own key inside its check, or a change's (`net.dns.answer`). */
const fieldKeySchema = z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/);

export const CONNECTIVITY_REPORT_SCHEMA_VERSION = 1;
export const CONNECTIVITY_CLOCK_STATUSES = ["ok", "gap", "skew", "unknown"] as const;
export const CONNECTIVITY_PHASES = ["open", "closed", "manual"] as const;
export const CONNECTIVITY_PLATFORMS = ["windows", "macos", "linux", "other"] as const;
export const CONNECTIVITY_VERDICT_STATUSES = ["ok", "warn", "fail", "unknown"] as const;

/** The numbers and instants a report may carry: Postgres and a browser both read them. */
const NUMBER_LIMIT = 1e12;
const INSTANT_MIN_MS = 0;
const INSTANT_MAX_MS = Date.UTC(2100, 0, 1);

const numeric = z.number().min(-NUMBER_LIMIT).max(NUMBER_LIMIT);
const instant = isoDateTime({ offset: true }).refine((value) => {
  const at = Date.parse(value);
  return at >= INSTANT_MIN_MS && at < INSTANT_MAX_MS;
}, "An instant between 1970 and 2100");

const toneSchema = z.enum(["neutral", "good", "warn", "bad", "muted"]);
const checkTypeSchema = z.string().regex(/^[a-z][a-z0-9_.]{1,47}$/);
const scalarSchema = z.union([z.string().max(500), numeric, z.boolean(), z.null()]);
const valueSchema = z.union([scalarSchema, z.array(z.string().max(200)).max(32)]);

export const connectivityFieldSchema = z.strictObject({
  key: fieldKeySchema,
  label: text(120),
  value: valueSchema,
  unit: text(16).nullish(),
  /** How to draw the value (`ms`, `bytes`, `ip`, `bool`…). Open: a reader that does not know one shows plain text. */
  kind: name(24),
  tone: toneSchema,
});

export const connectivityCheckSchema = z.strictObject({
  /** Open: `net.dns`, `prev.eof`, `test.future`. */
  type: checkTypeSchema,
  /** The version of this check's fields. */
  v: z.number().int().min(1).max(99),
  group: name(48),
  title: text(160),
  target: text(253).nullish(),
  /** The snapshot (`snapshots[].id`) the check ran in. */
  snapshot: name(48).nullish(),
  status: z.enum(["ok", "info", "warn", "fail", "skip", "unknown"]),
  summary: text(600).nullish(),
  startedAt: instant.nullish(),
  ms: z.number().min(0).max(86_400_000).nullish(),
  fields: z.array(connectivityFieldSchema).max(24),
  error: z.strictObject({ code: name(48), message: text(600).nullish() }).nullish(),
});

export const connectivityVerdictSchema = z.strictObject({
  code: name(48),
  status: z.enum(CONNECTIVITY_VERDICT_STATUSES),
  title: text(200),
  detail: text(1_200).nullish(),
  /** The checks it follows from. */
  checks: z.array(checkTypeSchema).max(32).nullish(),
});

const FORBIDDEN_TEXT: ReadonlyArray<readonly [RegExp, string]> = [
  // Control and bidirectional characters: they hide or reorder what the owner reads.
  // eslint-disable-next-line no-control-regex
  [/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/, "a control or bidirectional character"],
  // Half of a surrogate pair: jsonb refuses it.
  [/\p{Cs}/u, "an unpaired surrogate"],
  [/\bCGD-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}\b/i, "a diagnostics ticket"],
  [/\bDiagTicket\b/i, "a diagnostics ticket"],
  // 32 bytes in base64: a WireGuard private or preshared key.
  [/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=(?![A-Za-z0-9+/=])/, "a WireGuard key"],
  // OnlyMonster's media: the path itself names a fan's photo. The edge's own service files are what the doctor reads.
  [/\bompcdn\.com(?::\d+)?\/(?!cdn-cgi\/(?:styles\/|trace\b))[^\s"'<>,;)]/i, "a media address"],
  [/[?&](?:sig|exp|Signature|Policy)=/i, "a signed address"],
];

/**
 * Why a report's string is refused, or null. A report is shown to its author whole and kept 30 days: no key, ticket or
 * address of a fan's photo may be in it. An IP address is no reason: a report sent through the agency's own VPN carries
 * that node's address, and Hub marks it so instead.
 */
export function connectivityTextProblem(value: string): string | null {
  return FORBIDDEN_TEXT.find(([pattern]) => pattern.test(value))?.[1] ?? null;
}

function* stringsOf(value: unknown, path: Array<string | number>): Generator<{ path: Array<string | number>; value: string }> {
  if (typeof value === "string") {
    yield { path, value };
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* stringsOf(item, [...path, index]);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) yield* stringsOf(item, [...path, key]);
  }
}

/** One report, shared by ChatGoose Doctor and the extension. `test.future` in `checks[].type` is as good as `net.dns`. */
export const connectivityReportV1Schema = z.strictObject({
  schemaVersion: z.literal(CONNECTIVITY_REPORT_SCHEMA_VERSION),
  suite: name(48),
  preset: name(32).nullish(),
  trigger: z.enum(["auto", "button", "preset", "fault_now"]),
  run: z.strictObject({
    /** One outage or one check, whatever number of phases it takes. */
    episodeId: z.uuid(),
    phase: z.enum(CONNECTIVITY_PHASES),
    startedAt: instant,
    /** Null while the outage lasts (`open`). */
    endedAt: instant.nullable(),
  }),
  app: z.strictObject({
    name: text(40).min(1),
    version: text(40).min(1),
    ui: name(24),
    platform: z.enum(CONNECTIVITY_PLATFORMS),
    os: text(120),
    arch: text(24),
  }),
  clock: z.strictObject({
    status: z.enum(CONNECTIVITY_CLOCK_STATUSES),
    offsetMs: numeric.nullable(),
    utcOffsetMin: z.number().int().min(-840).max(840).nullable(),
  }),
  verdicts: z.array(connectivityVerdictSchema).min(1).max(12),
  checks: z.array(connectivityCheckSchema).max(160),
  /** Named states of the machine (before and after the VPN). */
  snapshots: z.array(z.strictObject({
    id: name(48),
    label: text(120),
    takenAt: instant,
    fields: z.array(connectivityFieldSchema).max(48),
  })).max(4),
  /** What differs between two snapshots; at most 200 changes in all. */
  diffs: z.array(z.strictObject({
    from: name(48),
    to: name(48),
    changes: z.array(z.strictObject({
      key: fieldKeySchema,
      label: text(120),
      before: valueSchema,
      after: valueSchema,
      tone: toneSchema,
    })).max(200),
  })).max(6),
  events: z.array(z.strictObject({
    at: instant,
    type: checkTypeSchema,
    text: text(300),
    tone: toneSchema.nullish(),
  })).max(300),
  /** The program cut events or fields to fit the size; verdicts and errors are never cut. */
  truncated: z.boolean(),
}).superRefine((report, ctx) => {
  const { startedAt, endedAt, phase } = report.run;
  if (endedAt !== null && Date.parse(endedAt) < Date.parse(startedAt)) {
    ctx.addIssue({ code: "custom", path: ["run", "endedAt"], message: "endedAt is before startedAt" });
  }
  if (phase === "closed" && endedAt === null) {
    ctx.addIssue({ code: "custom", path: ["run", "endedAt"], message: "a closed episode has its end" });
  }
  if (report.diffs.reduce((sum, diff) => sum + diff.changes.length, 0) > 200) {
    ctx.addIssue({ code: "custom", path: ["diffs"], message: "at most 200 changes in all" });
  }
  for (const { path, value } of stringsOf(report, [])) {
    const problem = connectivityTextProblem(value);
    if (problem !== null) {
      ctx.addIssue({ code: "custom", path, message: `the text holds ${problem}` });
      return;
    }
  }
});
export type ConnectivityReportV1 = z.infer<typeof connectivityReportV1Schema>;

/** What a ticket opens the program for, and the suites it runs, in order. */
export const DIAG_PRESET_SUITES = {
  outage: ["previews", "network", "session"],
  chatter: ["network", "previews", "stream", "ecosystem"],
  onboarding: ["network", "previews", "stream", "ecosystem"],
  contentops: ["network", "contentops", "ecosystem"],
  vpn: ["ab_vpn", "vpnprobe"],
} as const satisfies Record<string, readonly string[]>;
export type DiagPreset = keyof typeof DIAG_PRESET_SUITES;

/** A VPN node by its short name: never an address, never a key. */
export const diagVpnNodeSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

/** Nothing to say yet: the ticket names the person and the preset. */
export const diagSessionBodySchema = z.strictObject({});

export const diagSessionResponseSchema = z.object({
  serverTime: isoTimestamp,
  subject: z.object({ kind: z.enum(["user", "guest"]), name: z.string() }),
  preset: z.string(),
  suites: z.array(z.string()),
  /** The server's public address the program compares DNS answers with; null when the server does not name it. */
  edgeIPv4: z.string().nullable(),
  /** The extension as this person's browser last presented it: `chat-extension/<version>`. */
  chatgooseSeen: z.object({ version: z.string(), lastSeenAt: isoTimestamp.nullable() }).nullable(),
  /** The nodes whose live probe is offered: names only. */
  vpnNodes: z.array(diagVpnNodeSchema),
  /** The agency's VPN node this request came through, or null. */
  vpnAgencyEgress: diagVpnNodeSchema.nullable(),
  reportsLeft: z.number().int().min(0),
  expiresAt: isoTimestamp,
});
export type DiagSessionResponse = z.infer<typeof diagSessionResponseSchema>;

export const diagReportSubmitResponseSchema = z.object({
  receiptId: z.uuid(),
  /** This very report had already been kept: nothing was written and no report spent. */
  duplicate: z.boolean(),
  receivedAt: isoTimestamp,
  /** SHA-256 of the request's bytes, lower-case hex: the program shows the same text it sent. */
  reportSha256: z.string(),
  vpnAgencyEgress: diagVpnNodeSchema.nullable(),
  reportsLeft: z.number().int().min(0),
});
export type DiagReportSubmitResponse = z.infer<typeof diagReportSubmitResponseSchema>;

const TICKET_DESCRIPTION = "The ticket travels as `Authorization: DiagTicket CGD-XXXX-XXXX-XXXX`. In this order, before "
  + "the body is read: 503 while the owner's switch is off; 404 on a name that does not serve diagnostics; 403 with a "
  + "`Cookie` or an `Origin` (this is a program's door, not a page's); 404 with a query; 401, the same for every "
  + "ticket that does not open: unknown, expired, revoked, of a login or a person that left. ";

const refusals = {
  400: errorResponseSchema,
  401: errorResponseSchema,
  403: errorResponseSchema,
  404: errorResponseSchema,
  413: errorResponseSchema,
  429: errorResponseSchema,
  503: errorResponseSchema,
};

export const connectivityRouteSchemas = {
  diagSession: {
    auth: { kind: "public" },
    tags: ["diag"],
    summary: "What a diagnostics ticket opens: whose it is, what to check, what is left of it",
    description: `${TICKET_DESCRIPTION}Reads only. 30 requests a minute per address; body cap 1 KiB.`,
    body: diagSessionBodySchema,
    response: { 200: diagSessionResponseSchema, ...refusals },
  },
  diagReportSubmit: {
    auth: { kind: "public" },
    tags: ["diag"],
    summary: "Keep one connection report of ChatGoose Doctor",
    description: `${TICKET_DESCRIPTION}A report is one phase of one episode of the ticket's person: 201 the first time, `
      + "200 with the same receipt for the same bytes again (nothing is spent), 409 for other bytes under the same "
      + "episode and phase. A report holding a key, a ticket, a signed address or an address of OnlyMonster's media is "
      + "400; an IP address never is. 413 over 256 KiB, or over 512 KiB as stored. 429 `diag_ticket_daily_limit` after "
      + "50 new phases in 24 hours, `diag_ticket_spent` once the ticket has no reports left, `rate_limit_exceeded` over "
      + "30 requests a minute per address. Kept 30 days.",
    body: connectivityReportV1Schema,
    response: {
      200: diagReportSubmitResponseSchema,
      201: diagReportSubmitResponseSchema,
      409: errorResponseSchema,
      ...refusals,
    },
  },
} as const;
