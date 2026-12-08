// The live setting `catalogBatchEpochs` (CATALOG_BATCH_EPOCHS): the receipt-time windows inside which the
// canonicalizers pack one observation's catalog rows (`media.file_observed`, `vault.album_membership_observed`)
// into batch events instead of one event per row (apps/runtime/src/services/canonicalize/catalog-batches.ts).
//
//   [{"from": "2026-12-20T09:00:00Z"}]                                   one open epoch, [from, ∞)
//   [{"from": "2026-12-20T09:00:00Z", "to": "2027-01-10T00:00:00Z"}]     one closed epoch, [from, to)
//
// WHY EPOCHS AND NOT A SWITCH. Whether an observation yields singles or batches is decided by its own receipt
// time, never by the moment it is canonicalized: a version-bump replay, a rollback to an older image or a second
// process reading the setting a minute late all mint the same events (the same dedup keys) for one observation,
// so nothing is appended twice. That holds only while the past never changes — hence the write rule below
// (`catalogBatchEpochsTransitionError`): an epoch starts at least ten minutes after it is written (every process
// re-reads the setting each minute, so all of them know it before its first observation), the epochs already
// written never change, and an open epoch is closed only by an end in the future. The default `[]` batches nothing:
// every observation canonicalizes exactly as before this setting existed. Pure (no Node API): the dashboard reads
// the registry too.

export interface CatalogBatchEpoch {
  from: Date | string;
  to?: Date | string | null;
}

/** An epoch as the setting stores it: ISO instants, `to` null for an open epoch. */
export interface CatalogBatchEpochValue {
  from: string;
  to: string | null;
}

/** How far in the future a new epoch (or a new end) must lie when it is written. */
export const CATALOG_BATCH_EPOCH_LEAD_MS = 10 * 60_000;
/** Epochs one setting holds at most. */
export const CATALOG_BATCH_EPOCHS_MAX = 64;

const EXAMPLE = `[{"from": "2026-12-20T09:00:00Z"}]`;
const FIELDS = new Set(["from", "to"]);
/** An instant with an explicit zone: the setting is never read in the server's local time. */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):(\d{2}))$/;

type Parse<T> = { ok: true; value: T } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function instant(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = ISO_INSTANT.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year
    || calendarCheck.getUTCMonth() !== month - 1
    || calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }
  if (match[7] !== "Z") {
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function ms(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/** The setting, every epoch checked: sorted by `from`, never overlapping, only the last one open. */
export function parseCatalogBatchEpochs(text: string): Parse<CatalogBatchEpochValue[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: `is not JSON: a list of epochs, e.g. ${EXAMPLE}` };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: `is a list of epochs, e.g. ${EXAMPLE}` };
  if (parsed.length > CATALOG_BATCH_EPOCHS_MAX) return { ok: false, error: `names at most ${CATALOG_BATCH_EPOCHS_MAX} epochs` };
  const value: CatalogBatchEpochValue[] = [];
  for (const [index, raw] of parsed.entries()) {
    const where = `epoch ${index + 1}`;
    if (!isRecord(raw)) return { ok: false, error: `${where} must be {"from", "to"?}` };
    const unknown = Object.keys(raw).filter((key) => !FIELDS.has(key));
    if (unknown.length > 0) return { ok: false, error: `${where} has unknown fields ${unknown.join(", ")}; only from and to` };
    const from = instant(raw.from);
    if (from === null) return { ok: false, error: `${where}: from is an ISO instant with its zone, e.g. 2026-12-20T09:00:00Z` };
    const to = raw.to === undefined || raw.to === null ? null : instant(raw.to);
    if (raw.to !== undefined && raw.to !== null && to === null) {
      return { ok: false, error: `${where}: to is an ISO instant with its zone, or null for an open epoch` };
    }
    if (to !== null && Date.parse(to) <= Date.parse(from)) return { ok: false, error: `${where}: to must be after from` };
    const previous = value.at(-1);
    if (previous !== undefined) {
      if (previous.to === null) return { ok: false, error: `${where}: only the last epoch may be open` };
      if (Date.parse(from) < Date.parse(previous.to)) {
        return { ok: false, error: `${where} starts before epoch ${index} ends: epochs are sorted and never overlap` };
      }
    }
    value.push({ from, to });
  }
  return { ok: true, value };
}

/** The stored value, parsed. Unlike the other settings an unreadable value THROWS rather than reading as `[]`:
 *  both the write path and the boot schema refuse one, and quietly turning batching off would mint singles for
 *  observations a run before batched — the duplicates this setting exists to prevent. */
export function catalogBatchEpochsOf(text: string | undefined): CatalogBatchEpochValue[] {
  if (text === undefined) return [];
  const parsed = parseCatalogBatchEpochs(text);
  if (!parsed.ok) throw new Error(`catalogBatchEpochs ${parsed.error}`);
  return parsed.value;
}

/** Whether an observation received at `receivedAt` falls in an epoch: `from <= receivedAt < to` (no `to`: ∞). */
export function catalogBatchEpochCovers(epochs: readonly CatalogBatchEpoch[] | undefined, receivedAt: Date): boolean {
  if (epochs === undefined || epochs.length === 0) return false;
  const at = receivedAt.getTime();
  return epochs.some((epoch) => {
    const from = ms(epoch.from);
    const to = epoch.to === undefined || epoch.to === null ? Number.POSITIVE_INFINITY : ms(epoch.to);
    return Number.isFinite(from) && from <= at && at < to;
  });
}

/**
 * The write rule — why a change of the setting is refused, or null. The past is immutable: every epoch already
 * written stays as it is, except that the open one may be closed by an end at least ten minutes ahead; a new epoch
 * is appended after them and starts at least ten minutes ahead. Removing, moving or shortening an epoch would
 * change which events observations already canonicalized are owed, and a replay would mint them a second time.
 */
export function catalogBatchEpochsTransitionError(
  previous: readonly CatalogBatchEpochValue[],
  next: readonly CatalogBatchEpochValue[],
  now: Date,
): string | null {
  const earliest = now.getTime() + CATALOG_BATCH_EPOCH_LEAD_MS;
  const lead = `at least ${CATALOG_BATCH_EPOCH_LEAD_MS / 60_000} minutes from now`;
  // Every epoch that has already started or begins within LEAD is immutable:
  // a process could already be canonicalizing observations inside it. Purely
  // future epochs (from >= now + LEAD) have touched no observation yet and may
  // still be corrected or removed (e.g. a typo in the year).
  const firstFuture = previous.findIndex((epoch) => Date.parse(epoch.from) >= earliest);
  const frozen = firstFuture === -1 ? previous : previous.slice(0, firstFuture);
  if (next.length < frozen.length) return "an epoch already written is never removed";
  for (const [index, before] of frozen.entries()) {
    const after = next[index]!;
    if (after.from !== before.from) return `epoch ${index + 1}: from never changes once written`;
    if (after.to === before.to) continue;
    if (before.to !== null) return `epoch ${index + 1}: a closed epoch never changes`;
    if (after.to === null || Date.parse(after.to) < earliest) {
      return `epoch ${index + 1}: an open epoch closes only at an end ${lead}`;
    }
  }
  for (const [index, added] of next.slice(frozen.length).entries()) {
    if (Date.parse(added.from) < earliest) return `epoch ${frozen.length + index + 1}: a new epoch starts ${lead}`;
  }
  return null;
}
