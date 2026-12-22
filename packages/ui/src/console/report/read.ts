/**
 * A connection report as the screen reads it. The report describes itself, and its reader trusts nothing: a field that
 * is missing or of another type reads as absent, a name it does not know is shown as it came. Nothing here knows the
 * name of a single check.
 */

/** The report version this directory draws; any other is shown as raw JSON. */
export const REPORT_SCHEMA_VERSION = 1;

export type Tone = "neutral" | "good" | "warn" | "bad" | "muted";
export type ReportRecord = Record<string, unknown>;

export function record(value: unknown): ReportRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ReportRecord : {};
}

export function records(value: unknown): ReportRecord[] {
  return Array.isArray(value) ? value.map(record) : [];
}

/** A string or a number as text; anything else is no text. */
export function text(value: unknown): string {
  if (typeof value === "string") return value;
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

export function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter((one) => one !== "") : [];
}

const TONES: ReadonlySet<string> = new Set(["neutral", "good", "warn", "bad", "muted"]);

export function toneOf(value: unknown): Tone {
  return typeof value === "string" && TONES.has(value) ? value as Tone : "neutral";
}

/** The words of a check's or a verdict's status, and its colour. */
const STATUSES: Readonly<Record<string, { label: string; tone: Tone }>> = {
  ok: { label: "Хорошо", tone: "good" },
  info: { label: "К сведению", tone: "neutral" },
  warn: { label: "Внимание", tone: "warn" },
  fail: { label: "Сбой", tone: "bad" },
  skip: { label: "Пропущено", tone: "muted" },
  unknown: { label: "Не ясно", tone: "muted" },
};

export function statusOf(value: unknown): { label: string; tone: Tone } {
  const known = typeof value === "string" && Object.hasOwn(STATUSES, value) ? STATUSES[value] : undefined;
  return known ?? { label: text(value) || "Без статуса", tone: "muted" };
}

const NUMBER = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const BYTE_UNITS = ["Б", "КиБ", "МиБ", "ГиБ", "ТиБ"] as const;

export function duration(ms: number): string {
  if (Math.abs(ms) < 1_000) return `${NUMBER.format(ms)} мс`;
  if (Math.abs(ms) < 60_000) return `${NUMBER.format(Math.round(ms / 10) / 100)} с`;
  const seconds = Math.round(ms / 1_000);
  const [hours, minutes, rest] = [Math.floor(seconds / 3_600), Math.floor(seconds / 60) % 60, seconds % 60];
  return [hours > 0 ? `${hours} ч` : "", minutes > 0 ? `${minutes} мин` : "", rest > 0 ? `${rest} с` : ""].filter(Boolean).join(" ");
}

/** The exact count stays beside the rounded one: where a transfer broke is told by its bytes. */
function bytes(value: number): string {
  const exact = `${NUMBER.format(value)} Б`;
  let size = value;
  let unit = 0;
  while (Math.abs(size) >= 1_024 && unit < BYTE_UNITS.length - 1) { size /= 1_024; unit += 1; }
  return unit === 0 ? exact : `${NUMBER.format(size)} ${BYTE_UNITS[unit]} (${exact})`;
}

/** The kinds drawn in a way of their own. Every other kind, a future one too, is plain text with its unit. */
const NUMBER_KINDS: Readonly<Record<string, (value: number) => string>> = {
  ms: duration,
  duration_ms: duration,
  bytes,
};

/** A field's value in words. */
export function fieldText(value: unknown, kind?: unknown, unit?: unknown): string {
  if (value === null || value === undefined || value === "") return "нет данных";
  if (typeof value === "boolean") return value ? "да" : "нет";
  if (Array.isArray(value)) return texts(value).join(", ") || "нет данных";
  if (typeof value === "number" && Number.isFinite(value)) {
    const drawn = typeof kind === "string" && Object.hasOwn(NUMBER_KINDS, kind) ? NUMBER_KINDS[kind] : undefined;
    if (drawn !== undefined) return drawn(value);
    return [NUMBER.format(value), text(unit)].filter(Boolean).join(" ");
  }
  if (typeof value === "string") return [value, text(unit)].filter(Boolean).join(" ");
  return JSON.stringify(value) ?? "нет данных";
}

/** An instant of the report on the reader's clock, or in the zone the screen names; what is no instant, as it came. */
export function instant(value: unknown, timeZone: string | undefined, withDay: boolean): string {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at)) return text(value);
  return new Intl.DateTimeFormat("ru-RU", {
    ...(withDay ? { day: "2-digit", month: "2-digit", year: "numeric" } as const : {}),
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    ...(timeZone === undefined ? {} : { timeZone }),
  }).format(at);
}
