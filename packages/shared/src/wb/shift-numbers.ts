/**
 * A shift's numbers as everything shows them: «Смены», «Мои смены», the person's card, «Разбор смены». How they are counted
 * from the messages is apps/runtime shift-count.ts; what follows from a counted shift is here, one rule for the
 * server, the rows and the screens. Pure.
 */

const HOUR_SECONDS = 3600;
const PACE_BUCKET_MINUTES = 10;

export function shiftReviewMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * The average of prices, mills, rounded down to a whole mill in integers (never a float: money); null — none. The one
 * average of PPV prices, the server's and a screen's alike.
 */
export function averagePriceMills(prices: readonly number[]): number | null {
  if (prices.length === 0) return null;
  const total = prices.reduce((sum, price) => sum + BigInt(price), 0n);
  return Number(total / BigInt(prices.length));
}

/** Number of buckets on the review timeline, including breaks and both partial minutes. */
export function shiftPulseMinutes(start: number, end: number): number {
  return Math.max(1, Math.ceil(end / 60_000) - Math.floor(start / 60_000));
}

/** Journal sparkline: the review's ten-minute bins from its first wall-clock
 * minute. Store raw counts, including zeros and the last partial bucket. */
export function shiftPaceBuckets(start: number, end: number, messageTimes: readonly number[]): number[] {
  const values = new Array<number>(Math.ceil(shiftPulseMinutes(start, end) / PACE_BUCKET_MINUTES)).fill(0);
  const first = Math.floor(start / 60_000);
  for (const at of messageTimes) {
    const index = Math.floor((Math.floor(at / 60_000) - first) / PACE_BUCKET_MINUTES);
    values[Math.min(values.length - 1, Math.max(0, index))]! += 1;
  }
  return values;
}

/** What a shift's numbers, or one of its pages' part of them, are made of. */
export interface ShiftNumbersRow {
  /** Personal sends except Hi, over elapsed timeline buckets including breaks. Older stored rows have neither. */
  paceMessages?: number;
  paceMinutes?: number;
  paceSeries?: number[];
  /** The chatter's personal messages of the shift the fans could see. */
  messages: number;
  /** The chatter's mass messages of the shift: in the share of how the messages were written, not in `messages` or the PPVs. */
  massMessages: number;
  /** The chatter's personal PPVs (`shiftReviewPpv`), and of them the bought ones. */
  ppvSent: number;
  ppvBought: number;
  /** The archive's price of each personal PPV sent whose price it knows, and of each bought one, mills. */
  sentPrices: number[];
  boughtPrices: number[];
  /** «Брошенные PPV»: `shiftPpvWithoutFollowUp` SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS before the shift's end. */
  abandonedPpv: number;
  writtenFans: string[];
  paidFans: string[];
  /** How long the fan had waited for each of the chatter's replies (from the shift's start at most), seconds. */
  replyDelays: number[];
  /** How the chatter's messages of the shift, mass ones too, were written: the extension's word on each. */
  composed: { hand: number; reply: number; fix: number; other: number };
  /** The chatter's fans who wrote in the shift (or began waiting in it) and got no answer before its end. */
  waitingAtEnd: number;
  /** Of the personal messages, the texts with words (Hi aside) and of them the AI's sent as they were: «ИИ без правки». */
  textMessages: number;
  aiUnedited: number;
}

export type PaceCounts = Pick<ShownShiftNumbers, "paceMessages" | "paceMinutes">;

function hasPace(row: PaceCounts | null | undefined): row is { paceMessages: number; paceMinutes: number } {
  return row?.paceMessages !== undefined && row.paceMinutes !== undefined;
}

interface ShiftInput {
  workedMinutes: number;
  row: ShiftNumbersRow;
}

/**
 * The numbers of several pages' parts of one shift together: sums, every price and reply, each fan once. A shift's
 * worked minutes are not a part's: the reader takes them from the shift. Pure.
 */
export function mergeShiftNumbersParts(parts: readonly ShiftNumbersRow[]): ShiftNumbersRow {
  const sum = (pick: (part: ShiftNumbersRow) => number) => parts.reduce((total, part) => total + pick(part), 0);
  return {
    messages: sum((part) => part.messages),
    // Pages of one shift share the same timeline; count those minutes just once.
    ...(parts.every(hasPace) ? { paceMessages: sum((part) => part.paceMessages!), paceMinutes: parts[0]?.paceMinutes ?? 0 } : {}),
    ...(parts[0]?.paceSeries && parts.every((part) => part.paceSeries?.length === parts[0]!.paceSeries!.length)
      ? { paceSeries: parts[0].paceSeries.map((_, index) => sum((part) => part.paceSeries![index]!)) } : {}),
    massMessages: sum((part) => part.massMessages),
    ppvSent: sum((part) => part.ppvSent),
    ppvBought: sum((part) => part.ppvBought),
    sentPrices: parts.flatMap((part) => part.sentPrices),
    boughtPrices: parts.flatMap((part) => part.boughtPrices),
    abandonedPpv: sum((part) => part.abandonedPpv),
    writtenFans: [...new Set(parts.flatMap((part) => part.writtenFans))],
    paidFans: [...new Set(parts.flatMap((part) => part.paidFans))],
    replyDelays: parts.flatMap((part) => part.replyDelays),
    composed: {
      hand: sum((part) => part.composed.hand),
      reply: sum((part) => part.composed.reply),
      fix: sum((part) => part.composed.fix),
      other: sum((part) => part.composed.other),
    },
    waitingAtEnd: sum((part) => part.waitingAtEnd),
    textMessages: sum((part) => part.textMessages),
    aiUnedited: sum((part) => part.aiUnedited),
  };
}

/**
 * A part of a going shift as its row keeps it: what the clock alone adds to it, minutes and empty buckets, is left to the
 * reader (`goingNumbersAt`), so a minute in which nothing happened changes nothing. Pure.
 */
export function goingNumbers({ paceMinutes: _now, ...part }: ShiftNumbersRow): ShiftNumbersRow {
  if (part.paceSeries === undefined) return part;
  let length = part.paceSeries.length;
  while (length > 0 && part.paceSeries[length - 1] === 0) length -= 1;
  return { ...part, paceSeries: part.paceSeries.slice(0, length) };
}

/** The part at `now`. Pure. */
export function goingNumbersAt<T extends Pick<ShownShiftNumbers, "paceSeries">>(part: T, startedAt: number, now: number): T & { paceMinutes: number } {
  const paceMinutes = shiftPulseMinutes(startedAt, now);
  const series = part.paceSeries ?? [];
  const empty = Math.max(0, Math.ceil(paceMinutes / PACE_BUCKET_MINUTES) - series.length);
  return { ...part, paceMinutes, paceSeries: [...series, ...new Array<number>(empty).fill(0)] };
}

function replyMedianSeconds(delays: readonly number[]) {
  const middle = shiftReviewMedian(delays);
  return middle === null ? null : Math.round(middle);
}

/** The three marks alone. A team's average needs no fan sets, prices or pace totals for each colleague. */
export function qualityOfRow(row: ShiftNumbersRow) {
  const { replyDelays, waitingAtEnd, textMessages, aiUnedited } = row;
  return shiftQualityOf({
    replies: replyDelays.length, replyMedianSeconds: replyMedianSeconds(replyDelays), waitingAtEnd, textMessages, aiUnedited,
  });
}

/** The numbers as `teamChatterNumbers` and `accountShiftNumbers` send them (contracts `chatterNumbersSchema`). */
export interface ShownShiftNumbers {
  workedMinutes: number;
  /** Both always null: the confirmed reports they were of are gone. */
  revenueMills: number | null;
  revenuePerHourMills: number | null;
  fansWritten: number;
  fansPaid: number;
  messages: number;
  paceMessages?: number | undefined;
  paceMinutes?: number | undefined;
  paceSeries?: number[] | undefined;
  ppvSent: number;
  ppvBought: number;
  ppvAveragePriceMills: number | null;
  ppvSentAveragePriceMills: number | null;
  abandonedPpv: number;
  ppvShare: number | null;
  replies: number;
  replyMedianSeconds: number | null;
  repliesWithinHour: number;
  waitingAtEnd: number;
  composed: { hand: number; reply: number; fix: number; other: number };
  textMessages: number;
  aiUnedited: number;
}

/** Across shifts, add elapsed minutes and sends before dividing. A partial period has no pace. */
export function shiftPaceTotals(rows: readonly (PaceCounts | null | undefined)[]): PaceCounts {
  let paceMessages = 0;
  let paceMinutes = 0;
  for (const row of rows) {
    if (!hasPace(row)) return {};
    paceMessages += row.paceMessages;
    paceMinutes += row.paceMinutes;
  }
  return { paceMessages, paceMinutes };
}

/**
 * The numbers of one or more shifts together: a fan written to in several counts once; `waitingAtEnd` of several is
 * their average; the median reply is the review's, to the second. Pure.
 */
export function numbersOf(shifts: readonly ShiftInput[]): ShownShiftNumbers {
  const rows = shifts.map((shift) => shift.row);
  const sum = (pick: (row: ShiftNumbersRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
  const messages = sum((row) => row.messages);
  const ppvSent = sum((row) => row.ppvSent);
  const delays = rows.flatMap((row) => row.replyDelays);
  return {
    workedMinutes: shifts.reduce((total, shift) => total + shift.workedMinutes, 0),
    // No confirmed report any more: the fields stay, empty.
    revenueMills: null,
    revenuePerHourMills: null,
    fansWritten: new Set(rows.flatMap((row) => row.writtenFans)).size,
    fansPaid: new Set(rows.flatMap((row) => row.paidFans)).size,
    messages,
    ...shiftPaceTotals(rows),
    ...(rows.length === 1 && rows[0]?.paceSeries ? { paceSeries: rows[0].paceSeries } : {}),
    ppvSent,
    ppvBought: sum((row) => row.ppvBought),
    ppvAveragePriceMills: averagePriceMills(rows.flatMap((row) => row.boughtPrices)),
    ppvSentAveragePriceMills: averagePriceMills(rows.flatMap((row) => row.sentPrices)),
    abandonedPpv: sum((row) => row.abandonedPpv),
    // Personal PPVs of personal messages: a mailing is neither.
    ppvShare: messages === 0 ? null : ppvSent / messages,
    replies: delays.length,
    replyMedianSeconds: replyMedianSeconds(delays),
    repliesWithinHour: delays.filter((delay) => delay <= HOUR_SECONDS).length,
    waitingAtEnd: rows.length === 0 ? 0 : Math.round(sum((row) => row.waitingAtEnd) / rows.length),
    composed: {
      hand: sum((row) => row.composed.hand),
      reply: sum((row) => row.composed.reply),
      fix: sum((row) => row.composed.fix),
      other: sum((row) => row.composed.other),
    },
    textMessages: sum((row) => row.textMessages),
    aiUnedited: sum((row) => row.aiUnedited),
  };
}

/**
 * A shift's quality as every screen shows it: the journal, the person's card
 * and the review itself, so one shift never shows two sets of numbers. The
 * words are Workboard's (apps/workboard/src/shared/metrics.ts).
 */
export interface ShiftQuality {
  /** «Ответ, медиана»: the median of the chatter's replies in the shift, whole seconds; null — no reply. */
  replyMedianSeconds: number | null;
  /** «Без ответа к концу»: the chatter's fans who wrote in the shift (or began waiting in it) and got no answer before its end — now, for a shift going on. */
  unansweredAtEnd: number;
  /** «ИИ без правки»: the share (0…1) of the chatter's texts that are the AI's sent as it was; null — no texts. */
  aiUneditedShare: number | null;
}

/** The fields of a shift's numbers in `teamChatterNumbers` its quality reads. */
export interface ChatterNumbersLike {
  replies: number;
  replyMedianSeconds: number | null;
  waitingAtEnd: number;
  textMessages: number;
  aiUnedited: number;
}

/**
 * A shift's quality from `teamChatterNumbers`. Hub counts all three by the
 * review's rules (contracts shift-review-rules.ts): the reply median, «без ответа к
 * концу» and «ИИ без правки» agree with the shift's «Разбор смены» to the one.
 */
export function shiftQualityOf(numbers: ChatterNumbersLike): ShiftQuality {
  return {
    replyMedianSeconds: numbers.replies === 0 ? null : numbers.replyMedianSeconds,
    unansweredAtEnd: numbers.waitingAtEnd,
    aiUneditedShare: numbers.textMessages === 0 ? null : numbers.aiUnedited / numbers.textMessages,
  };
}

/** A shift's numbers beside its money («Смены»). */
export type ShiftNumbersShown = ShiftQuality & PaceCounts & Pick<ShownShiftNumbers, "messages" | "replies" | "repliesWithinHour">;

/** A shift's quality, pace and replies, without the full timeline. Pure. */
export function shownNumbersOf(row: ShiftNumbersRow, workedMinutes: number): ShiftNumbersShown {
  return shownShift(numbersOf([{ workedMinutes, row }]));
}

export function shownShift(numbers: ShownShiftNumbers): ShiftNumbersShown {
  const { messages, paceMessages, paceMinutes, replies, repliesWithinHour } = numbers;
  return { ...shiftQualityOf(numbers), messages, paceMessages, paceMinutes, replies, repliesWithinHour };
}

/** A period's quality: each number the plain average over its shifts that have one («…, в среднем за смену»). */
export interface PeriodQuality {
  /** The shifts averaged. */
  shifts: number;
  replyMedianSeconds: number | null;
  /** Not rounded: «1,4 в среднем за смену». */
  unansweredAtEnd: number | null;
  aiUneditedShare: number | null;
}

export function averageShiftQuality(shifts: readonly ShiftQuality[]): PeriodQuality {
  const mean = (values: readonly number[]) => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);
  const replies = mean(shifts.flatMap((shift) => (shift.replyMedianSeconds === null ? [] : [shift.replyMedianSeconds])));
  return {
    shifts: shifts.length,
    replyMedianSeconds: replies === null ? null : Math.round(replies),
    unansweredAtEnd: mean(shifts.map((shift) => shift.unansweredAtEnd)),
    aiUneditedShare: mean(shifts.flatMap((shift) => (shift.aiUneditedShare === null ? [] : [shift.aiUneditedShare]))),
  };
}
