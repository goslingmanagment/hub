import { wbCanonicalJson } from "./canonical.ts";

/**
 * What a person signs, as sixty-four characters: the row they look at says it, the command sends it back
 * (`expectedContentHash`, `expectedLineHash`), and Hub makes the same of what it reads under its locks: another one, and
 * nothing is written. Sums alone would not tell: two sales of one price change places and every total stays. One function
 * for both sides, so it is here and runs where it is called: the same text in the browser and in Hub, with nothing to
 * wait for (`crypto.subtle` is asynchronous, and there is none on a page opened without TLS).
 */
export interface ReportContentLine {
  transactionId: number | null;
  amountMills: number;
  group: string;
  /** Whose the sale is by the rule. */
  owner: string;
  shareWith: number | null;
  statement: string | null;
  settled: string | null;
  disputed: boolean;
}

export interface ReportContent {
  shiftId: number;
  reportDate: string;
  ruleVersion: string;
  lines: readonly ReportContentLine[];
  offPlatform: readonly { id: number; amountMills: number; state: string }[];
  /** Gengar's cards the signature takes in or refuses; a draft has none. */
  proposals: readonly { id: number; state: string }[];
}

/** The whole of a report but its comments: a comment changes no money and is not signed. In whatever order it comes. */
export function reportContentHash({ shiftId, reportDate, ruleVersion, lines, offPlatform, proposals }: ReportContent): string {
  return sha256Hex(wbCanonicalJson({
    shiftId, reportDate, ruleVersion,
    lines: lines.map(lineOf).sort((left, right) =>
      (left.transactionId ?? 0) - (right.transactionId ?? 0) || left.amountMills - right.amountMills
      || compare(wbCanonicalJson(left), wbCanonicalJson(right))),
    offPlatform: offPlatform.map(({ id, amountMills, state }) => ({ id, amountMills, state })).sort((left, right) => left.id - right.id),
    proposals: proposals.map(({ id, state }) => ({ id, state })).sort((left, right) => left.id - right.id),
  }));
}

/** One line of it: what a press on a single row of a counted report is checked by. */
export const reportLineHash = (line: ReportContentLine): string => sha256Hex(wbCanonicalJson(lineOf(line)));

/** The named fields alone, whatever else the caller's line has. */
const lineOf = ({ transactionId, amountMills, group, owner, shareWith, statement, settled, disputed }: ReportContentLine): ReportContentLine =>
  ({ transactionId, amountMills, group, owner, shareWith, statement, settled, disputed });

/** What a pot has to give on a day: the free part of each sale, and between whom. */
export interface PotContent {
  potId: number;
  day: string;
  sales: readonly { transactionId: number; baseMills: number }[];
  /** By their codes. */
  participants: readonly string[];
}

export const potContentHash = ({ potId, day, sales, participants }: PotContent): string => sha256Hex(wbCanonicalJson({
  potId, day,
  sales: sales.map(({ transactionId, baseMills }) => ({ transactionId, baseMills })).sort((left, right) => left.transactionId - right.transactionId),
  participants: [...participants].sort(),
}));

/** What the decision on a chargeback stands on: of whom how much may be taken back, and what is taken now. */
export interface ReversalContent {
  reversalId: number;
  saleNetMills: number;
  /** How it is decided now, or that it waits. */
  mode: string;
  targets: readonly {
    target: string;
    personId: number | null;
    potId: number | null;
    potState: string | null;
    reportDate: string | null;
    countedBaseMills: number;
    maxBaseMills: number;
    activeBaseMills: number | null;
  }[];
}

export const reversalContentHash = ({ reversalId, saleNetMills, mode, targets }: ReversalContent): string => sha256Hex(wbCanonicalJson({
  reversalId, saleNetMills, mode,
  targets: targets
    .map(({ target, personId, potId, potState, reportDate, countedBaseMills, maxBaseMills, activeBaseMills }) =>
      ({ target, personId, potId, potState, reportDate, countedBaseMills, maxBaseMills, activeBaseMills }))
    .sort((left, right) => compare(wbCanonicalJson(left), wbCanonicalJson(right))),
}));

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** The first 32 bits of the fractional parts of the cube roots of the first 64 primes, and of the square roots of the first 8. */
const [K, H] = ((): [Uint32Array, Uint32Array] => {
  const primes: number[] = [];
  for (let n = 2; primes.length < 64; n += 1) if (primes.every((prime) => n % prime !== 0)) primes.push(n);
  const fraction = (value: number) => Math.floor((value - Math.floor(value)) * 0x1_0000_0000);
  return [Uint32Array.from(primes, (prime) => fraction(Math.cbrt(prime))), Uint32Array.from(primes.slice(0, 8), (prime) => fraction(Math.sqrt(prime)))];
})();

/** SHA-256 of a text in UTF-8 (FIPS 180-4), lowercase hex. */
function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const blocks = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  blocks.set(bytes);
  blocks[bytes.length] = 0x80;
  const view = new DataView(blocks.buffer);
  view.setUint32(blocks.length - 8, Math.floor(bytes.length / 0x2000_0000));
  view.setUint32(blocks.length - 4, (bytes.length * 8) >>> 0);

  const state = Uint32Array.from(H);
  const w = new Uint32Array(64);
  const turn = (word: number, by: number) => (word >>> by) | (word << (32 - by));
  for (let at = 0; at < blocks.length; at += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(at + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const [near, far] = [w[i - 15]!, w[i - 2]!];
      w[i] = w[i - 16]! + (turn(near, 7) ^ turn(near, 18) ^ (near >>> 3)) + w[i - 7]! + (turn(far, 17) ^ turn(far, 19) ^ (far >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = state as unknown as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const first = (h + (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0;
      const second = ((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + first) >>> 0, c, b, a, (first + second) >>> 0];
    }
    for (const [i, value] of [a, b, c, d, e, f, g, h].entries()) state[i] = state[i]! + value;
  }
  return Array.from(state, (word) => word.toString(16).padStart(8, "0")).join("");
}
