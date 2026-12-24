import { z } from "zod";

import { businessDate, intId, isoTimestamp, mills, teamPeriodDays } from "./primitives.ts";
import { teamShiftSchema } from "./routes-client.ts";

// A chatter's own statistics (the cabinet's «Статистика»): the money of their
// actual shifts, how they write and sell, their records. One read, database
// only; the same body for the owner's and a team lead's view of a chatter.
//
// A shift and a visit are what routes-client.ts says. The money of a shift is
// the net of the sales on the pages it worked, from the chatter's first action
// there to its end — a guide, not a basis for pay: what a sale pays whom is the
// ledger's, from the shift's report. A sale another chatter's shift
// holds by the same rule is the money of who last wrote to its fan; neither
// wrote — it counts for both and is marked: Hub does not split it.

const count = z.number().int().nonnegative();

/** The longest window of the statistics, Moscow days. */
export const CHATTER_STATS_MAX_DAYS = 31;

/**
 * How the cabinet groups a sale: `ppv` — a message purchase, `tip` — a tip or
 * a stream tip, `subscription`, `post` — a post purchase.
 */
export const CHATTER_SALE_KINDS = ["ppv", "tip", "subscription", "post"] as const;
export type ChatterSaleKind = (typeof CHATTER_SALE_KINDS)[number];

const byKindSchema = z.object({ ppv: mills, tip: mills, subscription: mills, post: mills });

export const accountChatterStatsQuerySchema = z.object({
  /** Whole Moscow days back from the window's last day (`until`, default today), that day included. */
  days: z.coerce.number().int().min(1).max(CHATTER_STATS_MAX_DAYS).default(7),
  /**
   * The window's last Moscow day; default today. A past one shows that window
   * (a calendar week of Workboard's «Мои смены»); a later one keeps today inside
   * the window and lists the days to come empty — as `teamShiftSales`.
   */
  until: businessDate.optional(),
});

export const teamChatterStatsQuerySchema = accountChatterStatsQuerySchema.extend({
  /** The chatter to show; absent or not among `people` — the first of them. */
  userId: z.coerce.number().int().positive().optional(),
});

const periodTotalsSchema = z.object({
  shifts: count,
  workedMinutes: count,
  salesNetMills: mills,
  sales: count,
  /** The shifts' sales per hour of the shifts (money with no shift had no hour); null without worked time. */
  perHourMills: mills.nullable(),
});

const statsSaleSchema = z.object({
  at: isoTimestamp,
  netMills: mills,
  kind: z.enum(CHATTER_SALE_KINDS),
  pageLabel: z.string(),
  fanName: z.string().nullable(),
  /** Another chatter's shift holds it too and neither wrote to the fan: it counts for both. */
  overlap: z.boolean(),
});

export const chatterStatsSchema = z.object({
  user: z.object({ userId: intId, username: z.string() }),
  days: count,
  /** The start of the window's first Moscow day. */
  from: isoTimestamp,
  to: isoTimestamp,
  /** The chatter's first minute in the extension Hub knows; null — none. Before it shifts are unknown, never zero. */
  activitySince: isoTimestamp.nullable(),
  totals: periodTotalsSchema.extend({
    /** Of `salesNetMills`: sales that count for another chatter too (`overlap`). */
    overlapNetMills: mills,
    /** Of `salesNetMills`: the person's money with no shift of theirs (`withoutShift`); absent — none counted. */
    withoutShiftNetMills: mills.optional(),
    byKind: byKindSchema,
    /**
     * Was: credited by the confirmed shift reports (Chat Memory week 4). Those reports are gone — a shift's report is
     * its hand-in — so it is always 0, and `unconfirmedShifts` is every ended shift. Both stay for the answer's shape.
     */
    confirmedNetMills: mills,
    unconfirmedShifts: count,
    /** Messages with the chatter as their author. */
    messages: count,
    /** Fans the chatter wrote to in a shift; of them, who paid on that page after it, before the shift's end. */
    fansWritten: count,
    fansPaid: count,
  }),
  /** The window of the same length just before; null when Hub does not have the chatter's activity for all of it. */
  previous: periodTotalsSchema.nullable(),
  /** Every Moscow day of the window, the oldest first: the shifts of the day (`shifts[].date`) and their money. */
  daily: z.array(z.object({
    date: businessDate,
    salesNetMills: mills,
    /** Of `salesNetMills`: the day's money with no shift (`withoutShift`): a day with it and no shift is not empty. */
    withoutShiftNetMills: mills.optional(),
    byKind: byKindSchema,
    shifts: count,
    workedMinutes: count,
  })),
  /** The shifts of the window's days, the newest first: of every login of the person. */
  shifts: z.array(z.object({
    /**
     * The login that worked the shift: its review (`/shifts/:userId/:startedAt`) and its report are that login's, and two
     * logins' shifts of one start are two rows. Absent from an older server — `user.userId`'s.
     */
    userId: intId.optional(),
    /** The Moscow day holding most of the shift. */
    date: businessDate,
    startedAt: isoTimestamp,
    endedAt: isoTimestamp,
    ongoing: z.boolean(),
    workedMinutes: count,
    pauses: z.array(z.object({ from: isoTimestamp, to: isoTimestamp })),
    /** The pages the shift worked, the most active first. */
    pages: z.array(z.string()),
    salesNetMills: mills,
    /** What `salesNetMills` is made of, by kind (its parts add up to it): «Мои смены» draws a shift's sales from it. */
    byKind: byKindSchema,
    overlapNetMills: mills,
    /** Who else a sale of this one counts for (`overlap`). */
    together: z.array(z.string()),
    messages: count,
    /** Of `messages`: with a price. */
    ppvSent: count,
    fansWritten: count,
    fansPaid: count,
    /** Always null (see `totals.confirmedNetMills`): no confirmed report holds a shift any more. */
    confirmedNetMills: mills.nullable(),
    sales: z.array(statsSaleSchema),
  })),
  /** The window's visits, the newest first: not shifts, and not in the money above. Their sales: on the pages they wrote on, from the first action there, to a fan the chatter was the last to write to. */
  visits: z.array(z.object({
    date: businessDate,
    startedAt: isoTimestamp,
    endedAt: isoTimestamp,
    workedMinutes: count,
    messages: count,
    salesNetMills: mills,
    sales: count,
  })),
  /**
   * The pages of the window's shifts and of the money with no shift, the most money first: they add up to
   * `totals.salesNetMills`. A page taken from the reader counts here and names no fan in the rest.
   */
  pages: z.array(z.object({
    pageLabel: z.string(),
    platform: z.string(),
    salesNetMills: mills,
    sales: count,
    activeMinutes: count,
  })),
  /** Personal PPVs sent in the window (not a mass message, not a burst): the chatter's, and the team's on the same pages beside them. */
  ppv: z.object({
    sent: count,
    bought: count,
    netMills: mills,
    byPrice: z.array(z.object({ bucket: z.string(), sent: count, bought: count, netMills: mills, teamSent: count, teamBought: count })),
  }),
  /** Replies to a waiting fan and whether the fan bought within 24 hours: the chatter's, and the team's on the same pages. */
  replies: z.object({
    /** Replies up to here: a day before now, so each one's day for a purchase is over. */
    to: isoTimestamp,
    replies: count,
    bought: count,
    byDelay: z.array(z.object({ bucket: z.string(), replies: count, bought: count, teamReplies: count, teamBought: count })),
  }),
  /** How the chatter's messages were written: by hand, Reply, Fix, a greeting (Hi, Ping), anything else. */
  composed: z.object({ hand: count, reply: count, fix: count, greet: count, other: count }),
  /** The fans who brought the most in the chatter's shifts, up to five. */
  topFans: z.array(z.object({ fanName: z.string().nullable(), pageLabel: z.string(), netMills: mills, sales: count })),
  records: z.object({
    bestShift: z.object({ startedAt: isoTimestamp, salesNetMills: mills }).nullable(),
    bestDay: z.object({ date: businessDate, salesNetMills: mills }).nullable(),
    biggestSale: statsSaleSchema.omit({ overlap: true }).nullable(),
    /** Moscow days in a row with a shift, up to today (or up to yesterday while today has none yet). */
    streakDays: count,
    /** The longest such run in this window and the one before it. */
    longestStreakDays: count,
  }),
  /**
   * The first Moscow day counted by the one rule of whose a sale is (the screens' switch): a shift of that report date
   * or later has the sales their homes give it (none counts for two), dated by its report date. Absent — off.
   */
  ruleFrom: businessDate.optional(),
  /**
   * With `ruleFrom`: the sales of the window and the one before the rule gives the chatter's person with no work of
   * theirs to hold them (the owner's decision to someone who had no shift then), each its share, on the sale's report
   * day: in `totals`, `daily`, `previous` and the rest of the person's money, never in a shift's. The oldest first.
   */
  withoutShift: z.array(statsSaleSchema.omit({ overlap: true }).extend({ date: businessDate })).optional(),
  serverNow: isoTimestamp,
});

export const teamChatterStatsResponseSchema = z.object({
  /** The chatters active on the viewer's pages in the last CHATTER_STATS_MAX_DAYS days. */
  people: z.array(z.object({ userId: intId, username: z.string() })),
  /** The chosen chatter's statistics, on their pages the viewer reaches; null — nobody to show. */
  stats: chatterStatsSchema.nullable(),
  serverNow: isoTimestamp,
});

export type AccountChatterStatsQuery = z.infer<typeof accountChatterStatsQuerySchema>;
export type TeamChatterStatsQuery = z.infer<typeof teamChatterStatsQuerySchema>;
export type ChatterStats = z.infer<typeof chatterStatsSchema>;
export type TeamChatterStatsResponse = z.infer<typeof teamChatterStatsResponseSchema>;

// ── The team's shifts and their money (teamShiftSales) ──────────────────────
//
// «Команда → Смены»: every chatter's shifts of the window with their sales, by
// the rules above, in one read for the whole team — who earned what and when,
// against the window of the same length before. A chatter's sale another
// chatter's shift holds too and neither wrote to its fan counts for both of
// them (`overlapNetMills`); the team's own totals count every sale once.

export const teamShiftSalesQuerySchema = z.object({
  /** Whole Moscow days back from today, today included. */
  days: z.coerce.number().int().min(1).max(CHATTER_STATS_MAX_DAYS).default(7),
  /**
   * The window's last Moscow day; default today. A past one shows that window
   * (a calendar week); a later one keeps today inside the window and lists the
   * days to come empty.
   */
  until: businessDate.optional(),
  /** One page only: the shifts made of the work on it, its sales. */
  pageLabel: z.string().min(1).max(120).optional(),
  /** `numbers` — each shift with its review's numbers (`quality`). */
  with: z.enum(["numbers"]).optional(),
});

/**
 * Where «вне смен» shows a sale: a look-in's, a person's with no work of theirs to hold it (the owner gave it to someone
 * who had no shift then), the page's pot, a PPV waiting for its sender, the owner's decision, nobody's.
 */
export const OUTSIDE_SALE_HOMES = ["visit", "person", "pot", "waiting", "decide", "nobody"] as const;

/** The one rule's lines of «вне смен» (with `ruleFrom` only). */
const ruleLines = {
  personNetMills: mills.optional(), potNetMills: mills.optional(), waitingNetMills: mills.optional(), decideNetMills: mills.optional(),
};

const dayMoneySchema = z.object({
  date: businessDate,
  salesNetMills: mills,
  shifts: count,
  workedMinutes: count,
});

/** Owner home only. Sales from shifts, on the same Moscow report dates as the personal guide. */
const weeklyPaceSchema = z.object({
  from: businessDate,
  to: businessDate,
  rows: z.array(z.object({
    code: z.string(), name: z.string(), userIds: z.array(intId),
    salesNetMills: mills,
    targetMills: mills.nullable(), stretchMills: mills.nullable(),
    /** Planned sales through serverNow, including only the elapsed part of a current slot. */
    expectedMills: mills.nullable(),
    planned: count.nullable(), left: count.nullable(), flexible: z.boolean(),
    /** In Moscow schedule time. A live slot counts in left until its end. */
    currentUntil: isoTimestamp.nullable(), nextStart: isoTimestamp.nullable(),
    /** Per full shift equivalent, or the remaining balance if only a partial shift is left. */
    neededMills: mills.nullable(),
    state: z.enum(["behind", "on_pace", "upcoming", "starting", "reached", "stretch", "missed", "leave", "no_schedule", "learning", "pending"]),
  })),
});

/** Where a shift's numbers (or a period's) come from: the stored table, counted now, or not yet (never a zero). */
export const TEAM_QUALITY_STATUSES = ["stored", "live", "pending"] as const;

/** Personal sends except Hi and elapsed minutes including pauses. Older rows may lack both. */
const paceCounts = { paceMessages: count.optional(), paceMinutes: count.optional() };

/** A shift's quality, pace and replies by the review's rules. */
const shiftNumbersSchema = z.object({
  replyMedianSeconds: count.nullable(),
  unansweredAtEnd: count,
  aiUneditedShare: z.number().min(0).max(1).nullable(),
  messages: count,
  ...paceCounts,
  replies: count,
  repliesWithinHour: count,
});

const shiftQualitySchema = z.object({
  status: z.enum(TEAM_QUALITY_STATUSES),
  /** null — pending. */
  value: shiftNumbersSchema.nullable(),
});

export const teamShiftSalesResponseSchema = z.object({
  /** Full live owner only, last seven days through today, all pages. May be absent while unavailable. */
  weeklyPace: weeklyPaceSchema.optional(),
  /** The start of the window's first Moscow day. */
  from: isoTimestamp,
  /** The end of its last day, or now while it goes on. */
  to: isoTimestamp,
  /** The first minute of anyone's activity Hub has; null — none. Before it shifts are unknown, never zero. */
  knownSince: isoTimestamp.nullable(),
  /** The whole team: every sale once, though two shifts hold it; a day per Moscow day of the window, the oldest first. */
  team: periodTotalsSchema.extend({ daily: z.array(dayMoneySchema) }),
  /**
   * The same for the window of the same length just before, cut at the same point
   * (this week so far against last week up to the same hour); null — Hub does not
   * have the activity for all of it.
   */
  previous: periodTotalsSchema.nullable(),
  /**
   * Everyone with a shift in the window or the one before, the most money first. With `ruleFrom`, a login's money is its
   * shifts' and what the rule gives its person with no work to hold it (`outside` line `person`), on the sale's day.
   */
  chatters: z.array(periodTotalsSchema.extend({
    userId: intId,
    username: z.string(),
    /** Of `salesNetMills`: sales that count for another chatter too. */
    overlapNetMills: mills,
    /** Their window before; null — Hub did not have their activity for all of it (a newcomer, or before Hub counted). */
    previous: periodTotalsSchema.nullable(),
    daily: z.array(dayMoneySchema),
  })),
  /** The window's shifts, the newest first, with their money. */
  shifts: z.array(teamShiftSchema.extend({
    /** The Moscow day holding most of the shift. */
    date: businessDate,
    salesNetMills: mills,
    overlapNetMills: mills,
    sales: count,
    /** With `with=numbers`: the whole shift's, whatever page is asked. Absent — not asked, or not counted by this Hub: `teamChatterNumbers`. */
    quality: shiftQualitySchema.optional(),
  })),
  /**
   * The window's sales no shift holds, outside the money above: `visits` — a look-in's, its person the last to write to
   * the fan (as a visit's sales); `nobody` — the rest. By the Moscow day of the sale (one per day of the window, the
   * oldest first) and by page (the most first), and each sale, the oldest first. With `ruleFrom`, a sale the rule places
   * is where its home is when that is no person's shift, with four lines more: `person` — the rule gives it a person
   * with no work of theirs to hold it (the owner's decision to someone who had no shift then): it counts in that
   * person's row on the sale's day too, never in a shift's; `pot` — the page's pot (a tip under a post, a Campaign
   * contribution); `waiting` — a PPV waiting for its sender's next shift; `decide` — several shifts held it and none of
   * their people wrote last, no slot settles it: the owner's to decide. A sale the rule splits has a row per part.
   */
  outside: z.object({
    visitsNetMills: mills,
    nobodyNetMills: mills,
    ...ruleLines,
    daily: z.array(z.object({ date: businessDate, visitsNetMills: mills, nobodyNetMills: mills, ...ruleLines })),
    pages: z.array(z.object({ pageLabel: z.string(), visitsNetMills: mills, nobodyNetMills: mills, ...ruleLines })),
    sales: z.array(z.object({
      at: isoTimestamp,
      pageLabel: z.string(),
      fanName: z.string().nullable(),
      kind: z.enum(CHATTER_SALE_KINDS),
      netMills: mills,
      /** The look-in's person; with `home` `person`, the person's name; null — nobody's. */
      visitBy: z.string().nullable(),
      /** With `ruleFrom`: its line. */
      home: z.enum(OUTSIDE_SALE_HOMES).optional(),
    })),
  }),
  /**
   * The first Moscow day the window counts by the one rule of whose a sale is (the screens' switch): a shift of that
   * report date or later has the money its sales' homes give it, dated by its report date; an earlier one keeps the old
   * count. Absent — off: the old count throughout.
   */
  ruleFrom: businessDate.optional(),
  serverNow: isoTimestamp,
});

export type TeamShiftSalesQuery = z.infer<typeof teamShiftSalesQuerySchema>;
export type TeamShiftSalesResponse = z.infer<typeof teamShiftSalesResponseSchema>;

// ── Workboard «Команда»: a person's shifts and the team's people (teamPersonShifts, teamPeopleSummary) ─────────────
//
// The same window and money as `teamShiftSales` (Hub reads it once for every card and the list asking the same at
// once), cut to one login (`teamPersonShifts`: a card's «Работа») or summed by person over every login of theirs
// (`teamPeopleSummary`: the list), with the review's three numbers of each shift and who is on shift now. A guide, not a
// basis for pay.

/** A period of Moscow days, both included: at most CHATTER_STATS_MAX_DAYS, its first day today at the latest. */
const teamPeriodQuery = {
  from: businessDate,
  to: businessDate,
  /** One page only: the shifts made of the work on it, its sales. The shifts' numbers stay the whole shift's. */
  pageLabel: z.string().min(1).max(120).optional(),
};

const periodRefine = (value: { from: string; to: string }) => value.from <= value.to && teamPeriodDays(value.from, value.to) <= CHATTER_STATS_MAX_DAYS;
const periodMessage = { message: `from must be on or before to, at most ${CHATTER_STATS_MAX_DAYS} days` };

export const teamPersonShiftsQuerySchema = z.object({
  ...teamPeriodQuery,
  /** The login whose shifts to show. */
  userId: z.coerce.number().int().positive(),
}).refine(periodRefine, periodMessage);

export const teamPeopleSummaryQuerySchema = z.object(teamPeriodQuery).refine(periodRefine, periodMessage);

/** The window an answer counts: the period, and the one of the same length right before it, cut at the same point. */
const teamPeriodMetaSchema = z.object({
  /** When the answer was counted. */
  asOf: isoTimestamp,
  /** The start of the first day, and the end of the last one or now while it goes on. */
  window: z.object({ from: isoTimestamp, to: isoTimestamp }),
  previous: z.object({
    startsAt: isoTimestamp,
    endsAt: isoTimestamp,
    /** The period goes on: the one before is cut at the same point of it. */
    sameTime: z.boolean(),
  }),
  /** As `teamShiftSales`: the first day the one rule of whose a sale is counts; null — off. */
  ruleFrom: businessDate.nullable(),
  /** The first minute of activity Hub has (of the person's logins on a card, anyone's on the list); null — none. */
  knownSince: isoTimestamp.nullable(),
});

/** Who of a person is on shift now and when their last shift ended: from the shifts only (never an open tab). */
const personNowSchema = z.object({
  /** The start of a shift going on now; null — none. */
  onShiftSince: isoTimestamp.nullable(),
  /** The login working it (its review is that login's). */
  onShiftUserId: intId.nullable(),
  lastShiftEnd: isoTimestamp.nullable(),
  /** How far back the last shift is known, days: «не было смен N дней» says at most this. */
  quietDays: count,
});

const workTotalsSchema = z.object({
  shifts: count,
  workedMinutes: count,
  /** The shifts' sales and the money with no shift. */
  salesNetMills: mills,
  /** The shifts' sales per hour of the shifts: the money with no shift had no hour. Null without worked time. */
  perHourMills: mills.nullable(),
});

const periodWorkSchema = workTotalsSchema.extend({
  /** Of `salesNetMills`: the shifts' alone (`perHourMills` is of it). */
  shiftSalesNetMills: mills,
  /** Of `salesNetMills`: the money the rule gives with no shift to hold it. */
  withoutShiftNetMills: mills,
  /** Of `salesNetMills`: sales another person's shift holds too and neither wrote last. */
  overlapNetMills: mills,
});

/**
 * A period's numbers: the average over its finished shifts («…, в среднем за смену»), `averageShiftQuality`. `value`
 * null — no finished shift, or one of them still has no numbers (`pending`): an incomplete set is never averaged.
 */
const periodQualitySchema = z.object({
  status: z.enum(TEAM_QUALITY_STATUSES),
  value: z.object({
    shifts: count,
    replyMedianSeconds: count.nullable(),
    unansweredAtEnd: z.number().nonnegative().nullable(),
    aiUneditedShare: z.number().min(0).max(1).nullable(),
    replies: count,
    repliesWithinHour: count,
  }).nullable(),
});

/** The AI spend of the period's days (the owner's only): `microUsd` null — no request; `unavailable` — not read, never $0. */
const teamAiSpendSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), microUsd: z.number().int().nonnegative().nullable() }),
  z.object({ status: z.literal("unavailable") }),
]);

const personSaleSchema = statsSaleSchema;

export const teamPersonShiftsResponseSchema = z.object({
  meta: teamPeriodMetaSchema,
  /** The login asked: its name, role and state now, its pages the viewer reaches. */
  person: z.object({
    userId: intId,
    username: z.string(),
    role: z.string(),
    state: z.enum(["active", "invited", "disabled"]),
    disabledAt: isoTimestamp.nullable(),
    pages: z.array(z.string()),
  }),
  /** Who of the login's person (every login of theirs) is on shift now, on the viewer's pages. */
  now: personNowSchema,
  /** The login's period: the same as its row of `teamShiftSales`, to the mill. */
  work: periodWorkSchema,
  /** The window before; null — Hub did not have the login's activity for all of it. */
  previous: workTotalsSchema.nullable(),
  quality: periodQualitySchema,
  /** The period's shifts, the newest first. */
  shifts: z.array(z.object({
    userId: intId,
    /** The Moscow day it counts on. */
    date: businessDate,
    startedAt: isoTimestamp,
    endedAt: isoTimestamp,
    ongoing: z.boolean(),
    workedMinutes: count,
    pauses: z.array(z.object({ from: isoTimestamp, to: isoTimestamp })),
    /** The pages it worked, the most messages first. */
    pages: z.array(z.string()),
    salesNetMills: mills,
    overlapNetMills: mills,
    sales: count,
    perHourMills: mills.nullable(),
    quality: shiftQualitySchema,
    /** Every sale it counts (a split's part as its net), the oldest first. */
    saleList: z.array(personSaleSchema),
  })),
  /** The period's look-ins, the newest first: not shifts, and not in the money above. */
  visits: z.array(z.object({
    date: businessDate,
    startedAt: isoTimestamp,
    endedAt: isoTimestamp,
    workedMinutes: count,
    messages: count,
    salesNetMills: mills,
    sales: count,
  })),
  /** The money the rule gives the login's person with no work to hold it, on the sale's report day: in `work`, in no shift. */
  withoutShift: z.array(statsSaleSchema.omit({ overlap: true }).extend({ date: businessDate })),
  /** The owner's only (a session with a password): the login's AI spend of the period's days. */
  ai: teamAiSpendSchema.optional(),
});

export const teamPeopleSummaryResponseSchema = z.object({
  meta: teamPeriodMetaSchema,
  /** Someone has a whole window before to compare with; false — nobody. */
  comparable: z.boolean(),
  /** The team's middle: the median of the people's averages (`quality.value`). */
  team: z.object({ replyMedianSeconds: count.nullable(), unansweredAtEnd: z.number().nonnegative().nullable() }),
  /**
   * Everyone with a shift (or money) in the period or the one before, or on shift now, summed over every login of their
   * person — a deleted login's work too; a login no person holds is a line of its own (`personId` null).
   */
  people: z.array(z.object({
    personId: intId.nullable(),
    personCode: z.string().nullable(),
    userIds: z.array(intId),
    now: personNowSchema,
    /** null — no shift nor money in the period or the one before. */
    work: periodWorkSchema.nullable(),
    previous: workTotalsSchema.nullable(),
    /** Pace totals include ongoing shifts. Only finished shifts contribute to `value` and its status. */
    quality: periodQualitySchema.extend(paceCounts),
  })),
});

export type TeamPersonShiftsQuery = z.infer<typeof teamPersonShiftsQuerySchema>;
export type TeamPersonShiftsResponse = z.infer<typeof teamPersonShiftsResponseSchema>;
export type TeamPeopleSummaryQuery = z.infer<typeof teamPeopleSummaryQuerySchema>;
export type TeamPeopleSummaryResponse = z.infer<typeof teamPeopleSummaryResponseSchema>;
export type TeamQualityStatus = (typeof TEAM_QUALITY_STATUSES)[number];
