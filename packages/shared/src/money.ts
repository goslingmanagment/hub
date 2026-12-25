// The single money codec. Platform money is MILLS (bigint, 1/1000 USD,
// Fansly-native); AI cost is MICRO-USD (integer column, JS number). The 1000× footgun class dies by
// construction: every constructor names its SOURCE unit, there is no
// bare-number path, and the two units never mix without an explicit,
// direction-honest converter. Brands are compile-time only — zero runtime
// or stored-value change.

/** Platform money: thousandths of a USD. */
export type Mills = bigint & { readonly __unit?: "mills" };
/** AI-plane money: millionths of a USD (integer column, number in JS). */
export type MicroUsd = number & { readonly __unit?: "microUsd" };

/** DB drivers hand mills back as bigint, number, or numeric-string. */
export type MillsLike = bigint | number | string;

const COMMISSION_RATE_SCALE = 10_000n;

// ─── Source-named constructors (no bare-number path) ─────────────────────

/**
 * A value that is ALREADY mills — a DB column read (bigint / numeric-string)
 * or a mills-native platform integer (Fansly amounts are mills on the wire).
 * Numbers are truncated, strings parsed as integers — byte-identical to the
 * deleted `toMills`. (The spec sketched `millsFromDbBigint(bigint)`; pg
 * returns numeric columns as strings and adapters hand numbers, so ONE
 * honest already-mills constructor beats three near-duplicates.)
 */
export function millsFromInteger(value: MillsLike): Mills {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    return BigInt(Math.trunc(value));
  }
  return BigInt(value);
}

/**
 * Dollars (number or decimal string) → mills. Inherits `dollarsToMills`'s
 * parsing semantics byte-for-byte (fixed 3-place truncation of the fraction).
 */
export function millsFromDollars(value: number | string): Mills {
  const normalized = typeof value === "number"
    ? value.toFixed(3)
    : value.trim();

  const match = normalized.match(/^(-)?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new Error(`Invalid dollar amount "${value}"`);
  }

  const sign = match[1] ? -1n : 1n;
  const whole = BigInt(match[2] ?? "0");
  const fraction = (match[3] ?? "").padEnd(3, "0").slice(0, 3);

  return sign * ((whole * 1000n) + BigInt(fraction));
}

/**
 * Dollars as a float → mills, rounded to the nearest mill (a half goes up).
 * For values that arrive as JS numbers and may carry a rest below the mill,
 * which `millsFromDollars` cuts by the binary value (0.0045 → 4, here 5).
 */
export function millsFromDollarsRounded(value: number): Mills {
  return BigInt(Math.round(value * 1000));
}

/** Whole cents → mills (the `total_tip_amount_cents` bridge: ×10 exactly). */
export function millsFromCents(value: number | bigint): Mills {
  const cents = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  return cents * 10n;
}

/**
 * Mills → whole cents, the way back over the same bridge (a reader of
 * `message_archive.tip_amount_mills` serving a `…Cents` field). Exact on
 * whole cents (the inverse of `millsFromCents`); a sub-cent rest rounds half
 * away from zero, as the legacy Fansly cents write rounds a mills amount.
 */
export function millsToWholeCents(value: MillsLike): number {
  const mills = millsFromInteger(value);
  const magnitude = mills < 0n ? -mills : mills;
  const cents = (magnitude + 5n) / 10n;
  return Number(mills < 0n ? -cents : cents);
}

/** Dollars → micro-USD (AI plane). Rounded to the nearest integer micro-USD. */
export function microUsdFromDollars(value: number): MicroUsd {
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid dollar amount "${value}"`);
  }
  return Math.round(value * 1_000_000) as MicroUsd;
}

/**
 * Cents as Anthropic's cost report writes them (decimal strings,
 * `"123.78912"` is $1.2378912) → micro-USD (1 cent = 10 000 micro-USD). The
 * amounts are added exactly and the total is rounded ONCE, half away from
 * zero, so a day of many fractional lines carries no per-line rounding.
 */
export function microUsdFromCents(amounts: readonly string[]): MicroUsd {
  const { units, scale } = sumDecimalUnits(amounts);
  const scaled = units * 10_000n;
  const magnitude = scaled < 0n ? -scaled : scaled;
  const rounded = (magnitude + scale / 2n) / scale;
  return Number(scaled < 0n ? -rounded : rounded) as MicroUsd;
}

/** Dollars as the console's Cost CSV writes them ("6.10") → the same amount
 * in cents, a decimal string ("610"): the point moves, nothing is rounded. */
export function centsFromDollarsDecimal(value: string): string {
  const match = value.trim().match(/^(-)?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new Error(`Invalid dollar amount "${value}"`);
  }
  const fraction = match[3] ?? "";
  const whole = `${match[2]}${fraction.padEnd(2, "0").slice(0, 2)}`.replace(/^0+(?=\d)/, "");
  const rest = fraction.slice(2);
  const cents = rest ? `${whole}.${rest}` : whole;
  return match[1] && /[1-9]/.test(cents) ? `-${cents}` : cents;
}

/** The exact sum of decimal cent strings, as a decimal string (several cost
 * lines that land on one stored line). */
export function sumCentsDecimals(amounts: readonly string[]): string {
  const { units, scale, digits } = sumDecimalUnits(amounts);
  const magnitude = units < 0n ? -units : units;
  const whole = (magnitude / scale).toString();
  const fraction = digits > 0 ? `.${(magnitude % scale).toString().padStart(digits, "0")}` : "";
  return `${units < 0n ? "-" : ""}${whole}${fraction}`;
}

function sumDecimalUnits(amounts: readonly string[]) {
  const parsed = amounts.map((amount) => {
    const match = amount.trim().match(/^(-)?(\d+)(?:\.(\d+))?$/);
    if (!match) {
      throw new Error(`Invalid cents amount "${amount}"`);
    }
    return { negative: match[1] === "-", whole: match[2]!, fraction: match[3] ?? "" };
  });
  const digits = Math.max(0, ...parsed.map((value) => value.fraction.length));
  const scale = 10n ** BigInt(digits);
  let units = 0n;
  for (const value of parsed) {
    const magnitude = BigInt(value.whole + value.fraction.padEnd(digits, "0"));
    units += value.negative ? -magnitude : magnitude;
  }
  return { units, scale, digits };
}

/** An integer micro-USD value as stored (int column, number in JS). */
export function microUsdFromDbInt(value: number): MicroUsd {
  return Math.trunc(value) as MicroUsd;
}

// ─── Unit converters (the ONLY sanctioned mixing points) ─────────────────

/** Mills → micro-USD. Exact (×1000). */
export function millsToMicroUsd(value: Mills): MicroUsd {
  return Number(millsFromInteger(value) * 1000n) as MicroUsd;
}

/** Micro-USD → mills. LOSSY (truncates toward zero below the mill). */
export function microUsdToMills(value: MicroUsd): Mills {
  return BigInt(Math.trunc(value / 1000));
}

/**
 * The ledger's micro-dollars of PAY as mills of the ledger's own whole cents (its money.RoundCents: half to even):
 * a debt, an accrual or a payout reads on the screen exactly as `ledger payables` and `ledger payout prepare` print
 * it, never a cent off by Hub's truncation of the thousandths. Pay only: the reports' drafts keep their thousandths.
 */
export function payMillsOf(value: number): number {
  let cents = Math.trunc(value / 10_000);
  let rest = value % 10_000;
  if (rest < 0) {
    cents -= 1;
    rest += 10_000;
  }
  if (rest > 5_000 || (rest === 5_000 && cents % 2 !== 0)) cents += 1;
  return cents * 10;
}

// One formatter for both USD displays below: building it costs ~14 µs, using it ~0.3 µs.
const USD_CENTS = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * Micro-USD → a display string for the AI plane (the chatter's
 * own spend in `/account`). The AI ledger's unit is micro-USD, so the cabinet
 * must not divide by 1_000_000 by hand — it asks here, exactly as the platform
 * plane asks `formatUsdFromMills`. Sub-cent amounts round DOWN to `< $0.01`
 * rather than to `$0.00`, so a person who spent something never reads zero;
 * `approximate` prefixes the house `~` used by the owner's usage report.
 */
export function formatUsdFromMicroUsd(
  value: number,
  options: { approximate?: boolean } = {},
): string {
  const micro = microUsdFromDbInt(value);
  const prefix = options.approximate ? "~" : "";
  if (micro <= 0) return "$0";
  if (micro < 10_000) return `${prefix}< $0.01`;
  return prefix + USD_CENTS.format(micro / 1_000_000);
}

// ─── Display / aggregation over mills (names preserved) ──────────────────

export function millsToDecimalString(value: MillsLike): string {
  const mills = millsFromInteger(value);
  const sign = mills < 0n ? "-" : "";
  const absolute = mills < 0n ? -mills : mills;
  const whole = absolute / 1000n;
  const remainder = absolute % 1000n;

  return `${sign}${whole}.${remainder.toString().padStart(3, "0")}`;
}

/** Hub shows whole cents, dropping fractions of a cent towards zero. */
function displayCents(value: MillsLike): bigint {
  return millsFromInteger(value) / 10n;
}

/** For UI differences between two displayed dollar amounts only. Never use for an accrual or a payment. */
export function displayedDifferenceMills(total: MillsLike, part: MillsLike): Mills {
  return millsFromCents(displayCents(total) - displayCents(part));
}

export function formatUsdFromMills(value: MillsLike): string {
  return USD_CENTS.format(Number(displayCents(value)) / 100);
}

export function millsToNumber(value: MillsLike): number {
  return Number(millsFromInteger(value));
}

/** Mills → float dollars (wire fields that carry dollars, e.g. snapshot prices). */
export function millsToDollarsNumber(value: MillsLike): number {
  return Number(millsFromInteger(value)) / 1000;
}

/** Mills → whole dollars, rounded (telegram digest lines). */
export function millsToRoundedDollars(value: MillsLike): number {
  return Math.round(Number(millsFromInteger(value)) / 1000);
}

/** A whole percent of an amount, rounded half away from zero (a chatter's part of a shared sale). */
export function millsPercentOf(value: MillsLike, percent: number): Mills {
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new Error(`Invalid percent "${percent}"`);
  }
  return roundDiv(millsFromInteger(value) * BigInt(percent), 100n);
}

/**
 * An amount split between people by whole percents, the largest remainder (Hamilton) in mills: each part is cut to whole
 * mills, the mills left over go one each to the largest remainders (a tie to the lower login), the amount's sign kept. In
 * the order given; the parts sum to the amount exactly, each within a mill of its exact part. Percents that do not sum to
 * 100 (an old decision) split in proportion to their sum; all of them zero, nobody gets anything.
 */
export function millsSplitBy(
  value: MillsLike,
  shares: ReadonlyArray<{ userId: number; percent: number }>,
): Array<{ userId: number; percent: number; mills: Mills }> {
  const mills = millsFromInteger(value);
  const sign = mills < 0n ? -1n : 1n;
  const size = sign * mills;
  const whole = BigInt(shares.reduce((sum, share) => sum + share.percent, 0));
  if (whole <= 0n) return shares.map(({ userId, percent }) => ({ userId, percent, mills: 0n }));
  const parts = shares.map(({ userId, percent }) => {
    const exact = size * BigInt(percent);
    return { userId, percent, mills: exact / whole, rest: exact % whole };
  });
  const left = Number(size - sumMills(parts.map((part) => part.mills)));
  const byRest = [...parts].sort((a, b) => Number(b.rest - a.rest) || a.userId - b.userId);
  for (const part of byRest.slice(0, left)) part.mills += 1n;
  return parts.map(({ userId, percent, mills: part }) => ({ userId, percent, mills: sign * part }));
}

/** An amount rounded half away from zero to whole cents or whole dollars (a payout-sheet cell). */
export function millsRoundedTo(value: MillsLike, unit: "cent" | "dollar"): Mills {
  const step = unit === "cent" ? 10n : 1000n;
  return roundDiv(millsFromInteger(value), step) * step;
}

/** An amount divided by a positive whole count (income per paying fan, average check), rounded half away from zero. */
export function millsDividedBy(value: MillsLike, divisor: number): Mills {
  if (!Number.isInteger(divisor) || divisor <= 0) {
    throw new Error(`Invalid divisor "${divisor}"`);
  }
  return roundDiv(millsFromInteger(value), BigInt(divisor));
}

/**
 * What `credits` of a vendor cost at `centsPer1000` US cents a thousand (OnlyFansAPI's credits, shown
 * beside an album's price), rounded half away from zero to whole cents. Display only.
 */
export function millsFromCreditsAt(credits: number, centsPer1000: number): Mills {
  if (!Number.isInteger(credits) || credits < 0 || !Number.isInteger(centsPer1000) || centsPer1000 < 0) {
    throw new Error(`Invalid credits "${credits}" at "${centsPer1000}"`);
  }
  // credits x cents/1000 cents = credits x cents / 100 mills.
  return millsRoundedTo(millsPercentOf(BigInt(credits) * BigInt(centsPer1000), 1), "cent");
}

export function sumMills(values: Iterable<MillsLike>): Mills {
  let total = 0n;
  for (const value of values) {
    total += millsFromInteger(value);
  }
  return total;
}

/**
 * Legacy name for the dollars constructor — same function, kept because the
 * name is honest (its ~80 call sites predate the codec). New code should
 * prefer `millsFromDollars`.
 */
export const dollarsToMills = millsFromDollars;

// ─── Commission math (typed over mills) ───────────────────────────────────

function commissionRateToScaledInt(value: number) {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Invalid commission rate "${value}"`);
  }

  const normalized = value.toFixed(4);
  const match = normalized.match(/^(\d+)\.(\d{4})$/);
  if (!match) {
    throw new Error(`Invalid commission rate "${value}"`);
  }

  return (BigInt(match[1] ?? "0") * COMMISSION_RATE_SCALE) + BigInt(match[2] ?? "0");
}

function roundDiv(value: bigint, divisor: bigint) {
  if (value === 0n) {
    return 0n;
  }

  const sign = value < 0n ? -1n : 1n;
  const absolute = value < 0n ? -value : value;
  return sign * ((absolute + (divisor / 2n)) / divisor);
}

export function calculateNetMillsFromGross(
  grossMills: MillsLike,
  commissionRate: number,
): Mills {
  const gross = millsFromInteger(grossMills);
  const commissionRateScaled = commissionRateToScaledInt(commissionRate);
  if (commissionRateScaled === 0n) {
    return gross;
  }

  // OnlyFans rounds the platform fee to whole cents before subtracting it.
  const commissionFeeCents = roundDiv(gross * commissionRateScaled, COMMISSION_RATE_SCALE * 10n);
  return gross - (commissionFeeCents * 10n);
}

export function calculateGrossMillsFromNet(
  netMills: MillsLike,
  commissionRate: number,
): Mills {
  const net = millsFromInteger(netMills);
  const commissionRateScaled = commissionRateToScaledInt(commissionRate);
  if (commissionRateScaled === 0n) {
    return net;
  }

  const creatorShareScaled = COMMISSION_RATE_SCALE - commissionRateScaled;
  if (creatorShareScaled <= 0n) {
    throw new Error(`Invalid commission rate "${commissionRate}"`);
  }

  return roundDiv(net * COMMISSION_RATE_SCALE, creatorShareScaled);
}
