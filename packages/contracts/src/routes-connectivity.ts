import { userRoles } from "@agency_hub_core/shared";
import { z } from "zod";

import { businessDate, errorResponseSchema, isoDateTime, isoTimestamp, queryBooleanSchema } from "./primitives.ts";

// Connection diagnostics: why an employee's computer loses Hub or OnlyMonster's photos. ChatGoose Doctor, a portable
// program opened with a one-off ticket, asks `diagSession` what to check and sends what it found to
// `diagReportSubmit`; `diagVpnProbe` lends it one hourly key of a VPN node's probe responder. The chat extension sends
// the same report of its own (`clientConnectivityReport`) and takes a ticket for the program
// (`clientConnectivityTicket`). The owner reads both and gives tickets out (`admin*`).
// The report describes itself: a new check needs no change here, only a name of the right shape.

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

/**
 * What a ticket opens the program for, and the suites of the reports it sends, in order. `session` at the end is the
 * watch, which goes on while the window is open. `vpnprobe` is only offered: it runs after the person's own click.
 * The program has its own copy; `TestPresetsMatchHub` in tools/connection-doctor compares the two.
 */
export const DIAG_PRESET_SUITES = {
  outage: ["previews", "network", "session"],
  chatter: ["network", "previews", "stream", "ecosystem", "session"],
  onboarding: ["onboarding"],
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
  /** The same nodes with the modes `diagVpnProbe` serves on each, the default one first: names only. */
  vpnProbes: z.array(z.object({ node: diagVpnNodeSchema, modes: z.array(diagVpnNodeSchema) })),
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

// ── the VPN probe's hourly key ───────────────────────────────────────────────

export const diagVpnProbeBodySchema = z.strictObject({
  node: diagVpnNodeSchema,
  /** One of the node's modes (`diagSession`, `vpnProbes`); absent: its first. */
  mode: diagVpnNodeSchema.optional(),
});

/**
 * One WireGuard or AmneziaWG peer of the node's probe responder, good for this hour alone. The program keeps it in
 * memory: no key and no address of it may be in a report.
 */
export const diagVpnProbeResponseSchema = z.object({
  node: diagVpnNodeSchema,
  mode: diagVpnNodeSchema,
  endpoint: z.string(),
  port: z.number().int(),
  serverPublicKey: z.string(),
  /** The peer's own address inside the tunnel, `/32`. */
  clientAddress: z.string(),
  clientPrivateKey: z.string(),
  presharedKey: z.string(),
  /** The responder's address inside the tunnel: the only one it answers on. */
  tunnelTarget: z.string(),
  mtu: z.number().int(),
  /** AmneziaWG's masking parameters by its own names; `headerProtectionKey` (base64) when the responder has one. */
  awgParams: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  /** Names the mode's settings without revealing them: a report repeats it as the check's field `config_version`. */
  configVersion: z.string().regex(/^[0-9a-f]{8}$/),
  /** The responder forgets the key by then: at most 70 minutes. */
  expiresAt: isoTimestamp,
});
export type DiagVpnProbeResponse = z.infer<typeof diagVpnProbeResponseSchema>;

/** The key of a check's field that names the VPN settings a probe ran with (`diagVpnProbe`, `configVersion`). */
export const CONNECTIVITY_CONFIG_VERSION_FIELD = "config_version";

// ── the chat extension ───────────────────────────────────────────────────────

export const clientConnectivityReportResponseSchema = z.object({
  receiptId: z.uuid(),
  /** This very report had already been kept: nothing was written. */
  duplicate: z.boolean(),
  receivedAt: isoTimestamp,
  /** SHA-256 of the request's bytes, lower-case hex. */
  reportSha256: z.string(),
});
export type ClientConnectivityReportResponse = z.infer<typeof clientConnectivityReportResponseSchema>;

/** Nothing to choose: the ticket is the caller's own, for a chatter's check. */
export const clientConnectivityTicketBodySchema = z.strictObject({});

export const clientConnectivityTicketResponseSchema = z.object({
  /** The page that hands ChatGoose Doctor over, the ticket after `#`. Shown this once: only a hash is kept. */
  link: z.string(),
  expiresAt: isoTimestamp,
});
export type ClientConnectivityTicketResponse = z.infer<typeof clientConnectivityTicketResponseSchema>;

// ── the owner's console ──────────────────────────────────────────────────────

export const CONNECTIVITY_SOURCES = ["doctor", "chatgoose"] as const;
/** How an outage in the browser and the program's check of the same computer at the same time read together. */
export const CONNECTIVITY_CORRELATIONS = ["browser_only", "both", "possible", "no_doctor_data"] as const;
export type ConnectivityCorrelationState = (typeof CONNECTIVITY_CORRELATIONS)[number];
export const CONNECTIVITY_LIST_LIMIT = 200;

/** Whose the report is: `u:<login id>` or, for a guest, `g:<ticket id>`. */
const subjectKeySchema = z.string().regex(/^[ug]:[0-9]{1,19}$/);

export const adminConnectivityReportsQuerySchema = z.object({
  /** Days of Europe/Moscow, both ends in; without them the last 7. */
  from: businessDate.optional(),
  to: businessDate.optional(),
  subject: subjectKeySchema.optional(),
  /** A login's role, or `guest`. */
  role: z.enum([...userRoles, "guest"]).optional(),
  source: z.enum(CONNECTIVITY_SOURCES).optional(),
  platform: z.enum(CONNECTIVITY_PLATFORMS).optional(),
  suite: name(48).optional(),
  /** The headline verdict's code. */
  verdict: name(48).optional(),
  /** Only what ended in `warn` or `fail`. */
  problemsOnly: queryBooleanSchema.optional(),
});
export type AdminConnectivityReportsQuery = z.infer<typeof adminConnectivityReportsQuerySchema>;

const connectivitySubjectSchema = z.object({
  key: z.string(),
  kind: z.enum(["user", "guest"]),
  name: z.string(),
  username: z.string().nullable(),
  role: z.string().nullable(),
});

export const connectivityReportHeadSchema = z.object({
  receiptId: z.uuid(),
  subject: connectivitySubjectSchema,
  source: z.enum(CONNECTIVITY_SOURCES),
  platform: z.enum(CONNECTIVITY_PLATFORMS),
  clientVersion: z.string(),
  suite: z.string(),
  episodeId: z.uuid(),
  phase: z.enum(CONNECTIVITY_PHASES),
  /** The worst verdict of the report: its status, code and words. */
  status: z.enum(CONNECTIVITY_VERDICT_STATUSES),
  verdictCode: z.string(),
  verdictTitle: z.string(),
  startedAt: isoTimestamp,
  endedAt: isoTimestamp.nullable(),
  durationSec: z.number().int().nullable(),
  clockStatus: z.enum(CONNECTIVITY_CLOCK_STATUSES),
  /** The agency's VPN node the report came through, or null. */
  vpnAgencyEgress: z.string().nullable(),
  /**
   * The other program's reports of the same person within 30 seconds. An outage of the browser is `browser_only` only
   * beside Doctor's healthy report about the same service from the same kind of computer with both clocks right, `both`
   * when Doctor saw that service fail too, `possible` when Doctor looked at something else or anything of it is unsure,
   * `no_doctor_data` when there is none. Null: a Doctor report with no pair, or the browser had no failure to explain.
   */
  correlation: z.object({ state: z.enum(CONNECTIVITY_CORRELATIONS), receiptIds: z.array(z.uuid()) }).nullable(),
  receivedAt: isoTimestamp,
});
export type ConnectivityReportHead = z.infer<typeof connectivityReportHeadSchema>;

export const adminConnectivityReportsResponseSchema = z.object({
  range: z.object({ from: z.string(), to: z.string(), timeZone: z.string() }),
  /** One row per episode, by its last word: `closed`, else `manual`, else `open`. The latest received first. */
  items: z.array(connectivityReportHeadSchema),
  /** Every episode the filters match; `items` holds at most `CONNECTIVITY_LIST_LIMIT` of them. */
  total: z.number().int().min(0),
  /** What the range holds before the other filters: the choices of the console's lists. */
  facets: z.object({
    subjects: z.array(z.object({ key: z.string(), kind: z.enum(["user", "guest"]), name: z.string() })),
    suites: z.array(z.string()),
    verdicts: z.array(z.string()),
  }),
  asOf: isoTimestamp,
});
export type AdminConnectivityReportsResponse = z.infer<typeof adminConnectivityReportsResponseSchema>;

export const adminConnectivityReportResponseSchema = connectivityReportHeadSchema.extend({
  /** The report as it was kept (`connectivityReportV1Schema`; a later version as it came). */
  report: z.record(z.string(), z.unknown()),
  /** Of the bytes the program sent and showed its person, lower-case hex. */
  reportSha256: z.string(),
  /** Where the request came from. ChatGoose Doctor's alone: an extension's report keeps no address. */
  clientIp: z.string().nullable(),
  ingressHost: z.string().nullable(),
  expiresAt: isoTimestamp,
  /** Every kept phase of the episode, this one too, in the order they came. */
  phases: z.array(z.object({ receiptId: z.uuid(), phase: z.enum(CONNECTIVITY_PHASES), receivedAt: isoTimestamp })),
  /** For each VPN setting the report probed: the successful probe of the same `configVersion` nearest in time. */
  nearestVpnProbes: z.array(z.object({
    configVersion: z.string(),
    /** Null: nobody's probe of these settings succeeded in the days kept. */
    success: z.object({
      receiptId: z.uuid(),
      subjectName: z.string(),
      platform: z.enum(CONNECTIVITY_PLATFORMS),
      startedAt: isoTimestamp,
    }).nullable(),
  })),
});
export type AdminConnectivityReportResponse = z.infer<typeof adminConnectivityReportResponseSchema>;

const diagPresetSchema = z.enum(Object.keys(DIAG_PRESET_SUITES) as [DiagPreset, ...DiagPreset[]]);

export const DIAG_TICKET_DAYS_MAX = 30;
export const DIAG_TICKET_REPORTS_MAX = 500;

export const adminDiagTicketSchema = z.object({
  id: z.number().int(),
  /** `CGD-` and the first four characters: the rest is not kept. */
  codePrefix: z.string(),
  subject: z.object({ kind: z.enum(["user", "guest"]), name: z.string(), username: z.string().nullable() }),
  preset: z.string(),
  vpnNodes: z.array(z.string()),
  origin: z.enum(["cli", "console", "chatgoose"]),
  usedCount: z.number().int(),
  maxReports: z.number().int(),
  createdAt: isoTimestamp,
  expiresAt: isoTimestamp,
  revokedAt: isoTimestamp.nullable(),
});
export type AdminDiagTicket = z.infer<typeof adminDiagTicketSchema>;

export const adminDiagTicketsQuerySchema = z.object({
  /** The expired and revoked ones too, for the 7 days they are kept. */
  all: queryBooleanSchema.optional(),
});

export const adminDiagTicketsResponseSchema = z.object({
  tickets: z.array(adminDiagTicketSchema),
  /** Whether Hub serves ChatGoose Doctor now: with the switch off a ticket opens nothing. */
  doctorEnabled: z.boolean(),
  vpnProbeEnabled: z.boolean(),
  /** The nodes a login's ticket may offer. */
  vpnNodes: z.array(z.string()),
});
export type AdminDiagTicketsResponse = z.infer<typeof adminDiagTicketsResponseSchema>;

export const adminDiagTicketIssueBodySchema = z.strictObject({
  /** One of the two: a login of the live team, or a guest by name (a candidate with no login). */
  login: z.string().min(1).max(120).optional(),
  guest: z.string().min(2).max(80).optional(),
  preset: diagPresetSchema,
  /** Never a guest's. */
  vpnNodes: z.array(diagVpnNodeSchema).max(4).optional(),
  days: z.number().int().min(1).max(DIAG_TICKET_DAYS_MAX).optional(),
  maxReports: z.number().int().min(1).max(DIAG_TICKET_REPORTS_MAX).optional(),
});
export type AdminDiagTicketIssueBody = z.infer<typeof adminDiagTicketIssueBodySchema>;

export const adminDiagTicketIssueResponseSchema = z.object({
  id: z.number().int(),
  /** The whole ticket and its page, this once: only a hash is kept. */
  code: z.string(),
  link: z.string(),
  expiresAt: isoTimestamp,
});
export type AdminDiagTicketIssueResponse = z.infer<typeof adminDiagTicketIssueResponseSchema>;

const TICKET_DESCRIPTION = "The ticket travels as `Authorization: DiagTicket CGD-XXXX-XXXX-XXXX`. In this order, before "
  + "the body is read: 503 while the owner's switch is off; 404 on a name that does not serve diagnostics; 403 with a "
  + "`Cookie` or an `Origin` (this is a program's door, not a page's); 404 with a query; 401, the same for every "
  + "ticket that does not open: unknown, expired, revoked, of a login or a person that left. ";

const OWNER_DESCRIPTION = "The live owner's own console session. Test logins are never in it. `Cache-Control: no-store`. ";
const CHATGOOSE_DESCRIPTION = "The chat extension's own token alone (`client: \"chat-extension\"`): a full device token, "
  + "another client's or a session is 403. 503 while the owner's `chatExtensionConnectivityEnabled` (or the extension's "
  + "master switch) is off; the bootstrap lists `connectivity-reports-v1` only while both are on. In production only on "
  + "gosling-agency.ru: 404 on any other name. ";

const ownerRefusals = {
  400: errorResponseSchema,
  401: errorResponseSchema,
  403: errorResponseSchema,
  429: errorResponseSchema,
};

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
  diagVpnProbe: {
    auth: { kind: "public" },
    tags: ["diag"],
    summary: "Lend a ticket one hourly key of a VPN node's probe responder",
    description: `${TICKET_DESCRIPTION}The probe has a switch of its own (503 while off). 403 for a guest and for a node `
      + "the ticket does not name; 404 for a node or a mode the server no longer has. A key is given out once: each node "
      + "and mode has 100 an hour, then 429 `diag_vpn_slots_spent` until the next. 429 `diag_ticket_probe_limit` after 12 "
      + "of a ticket in 24 hours, `rate_limit_exceeded` over 6 requests a minute per address. Body cap 1 KiB. The answer "
      + "holds keys: `Cache-Control: no-store`, never logged, never in a report.",
    body: diagVpnProbeBodySchema,
    response: { 200: diagVpnProbeResponseSchema, ...refusals },
  },
  clientConnectivityReport: {
    auth: { kind: "apiKey" },
    tags: ["client"],
    summary: "Keep one connection report of the chat extension, under its person's name",
    description: `${CHATGOOSE_DESCRIPTION}The report is ChatGoose Doctor's (\`diagReportSubmit\`) and is kept by the same `
      + "rules: 201 the first time, 200 with the same receipt for the same bytes again, 409 for other bytes under the same "
      + "episode and phase, 400 for a key, a ticket, a signed address or an address of OnlyMonster's media in it, 413 "
      + "over 32 KiB. 30 requests an hour per person. No address of the person is kept. Kept 30 days; never a source of "
      + "shifts, pay or sanctions.",
    body: connectivityReportV1Schema,
    response: {
      200: clientConnectivityReportResponseSchema,
      201: clientConnectivityReportResponseSchema,
      409: errorResponseSchema,
      ...refusals,
    },
  },
  clientConnectivityTicket: {
    auth: { kind: "apiKey" },
    tags: ["client"],
    summary: "A ChatGoose Doctor ticket for the extension's own person",
    description: `${CHATGOOSE_DESCRIPTION}The ticket is the caller's, for 24 hours, with the \`chatter\` preset and no VPN `
      + "node. 429 `diag_ticket_daily_limit` after 10 of a person in 24 hours. Body cap 1 KiB.",
    body: clientConnectivityTicketBodySchema,
    response: { 201: clientConnectivityTicketResponseSchema, ...refusals },
  },
  adminConnectivityReports: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "Connection reports of the team's computers, one row per episode",
    description: `${OWNER_DESCRIPTION}Read-only and database-only: the reports of ChatGoose Doctor and the chat extension `
      + "kept in the last 30 days, without their bodies. An episode is filed under the day its row was received. "
      + "`vpnAgencyEgress`: the request came from an address of the agency's own VPN.",
    querystring: adminConnectivityReportsQuerySchema,
    response: { 200: adminConnectivityReportsResponseSchema, ...ownerRefusals },
  },
  adminConnectivityReport: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "One connection report whole, by its receipt",
    description: `${OWNER_DESCRIPTION}404 once it is past its 30 days.`,
    params: z.object({ receiptId: z.uuid() }),
    response: { 200: adminConnectivityReportResponseSchema, 404: errorResponseSchema, ...ownerRefusals },
  },
  adminDiagTickets: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "ChatGoose Doctor tickets, newest first",
    description: `${OWNER_DESCRIPTION}Never a ticket's code: it is not kept.`,
    querystring: adminDiagTicketsQuerySchema,
    response: { 200: adminDiagTicketsResponseSchema, ...ownerRefusals },
  },
  adminDiagTicketIssue: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "Issue a ChatGoose Doctor ticket to a login or to a named guest",
    description: `${OWNER_DESCRIPTION}The answer is the only place its code is ever in: only a hash is kept. 7 days and 200 `
      + "reports unless said otherwise. 400 for both or neither of `login` and `guest`, for a VPN node offered to a guest "
      + "and for a node the server has no probe of; 404 for a login that is not of the live team.",
    body: adminDiagTicketIssueBodySchema,
    response: { 201: adminDiagTicketIssueResponseSchema, 404: errorResponseSchema, ...ownerRefusals },
  },
  adminDiagTicketRevoke: {
    auth: { kind: "owner-session" },
    tags: ["admin"],
    summary: "End a ChatGoose Doctor ticket at once; its reports stay",
    description: `${OWNER_DESCRIPTION}404 when there is none or it was already revoked.`,
    params: z.object({ id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
    response: { 200: z.object({ revoked: z.literal(true) }), 404: errorResponseSchema, ...ownerRefusals },
  },
} as const;
