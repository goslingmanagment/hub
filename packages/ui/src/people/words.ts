/**
 * The words of the people both products draw (Hub «Люди», Workboard «Команда»): statuses, roles and states, shares, the
 * comparison's words, the kinds of a sale, the days of a slot. Pure; no React. The three quality numbers of a shift have
 * their words in Workboard's `@/shared/metrics` (D1), not here.
 */
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import type { PersonStatus } from "../components/Person.js";
import { formatDay, formatPercent, formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/look/format";
import { addDays, isMoscowDay, moscowDayOf, weekdayIndex, type MoscowDay } from "@agency_hub_core/look/moscow";
import { ruPlural } from "@agency_hub_core/look/plural";
import type { ResolvedPeriod } from "../period.js";

/** The kind of a sale in a shift (`teamChatterStats`). */
export type SaleKind = NonNullable<KernelOperationResponse<"teamChatterStats">["stats"]>["shifts"][number]["sales"][number]["kind"];

/** A login's role. */
export type PersonRole = "owner" | "team_lead" | "chatter" | "content_manager";
/** A login's state. */
export type PersonState = "active" | "invited" | "disabled";

/** Now, whatever the period: from the shifts only. */
export interface PersonNow {
  /** The start of the shift going on now; null — not on a shift. */
  onShiftSince: string | null;
  /** The end of the person's last shift Hub was asked about; null — none in `quietDays`. */
  lastShiftEnd: string | null;
  /** How many days back «no shift» is known (the reads' reach); 0 — not known. */
  quietDays: number;
}

export const ROLE_WORD: Readonly<Record<PersonRole, string>> = {
  owner: "Владелец",
  team_lead: "Тимлид",
  chatter: "Чаттер",
  content_manager: "Контент-менеджер",
};

/**
 * The dot of a person and the words beside it — from the shifts only, never
 * from the extension being open (that is «Доступ → Устройства»): «на смене с
 * 21:00», «смена сегодня до 18:10», «смена вчера до 07:31»,
 * «за 7 дней смен не было» (Hub looks only that far back), «доступ отключён 26 окт.».
 * No «был/была»: the words have no gender.
 */
export function statusOf(person: { state: PersonState | null; disabledAt: string | null; now: PersonNow; role?: PersonRole | null }, now: number = Date.now()): { status: PersonStatus; words: string } {
  if (person.state === "disabled") {
    return { status: "disabled", words: person.disabledAt ? `доступ отключён ${formatDay(person.disabledAt)}` : "доступ отключён" };
  }
  if (person.state === "invited") return { status: "invited", words: "ждёт регистрации" };
  if (person.now.onShiftSince) return { status: "working", words: `на смене с ${formatTimeOfDay(person.now.onShiftSince)}` };
  if (person.now.lastShiftEnd) return { status: "away", words: lastShiftWords(person.now.lastShiftEnd, now) };
  // Nothing is said of the owner, who does not work shifts, nor when the shifts were not read. A team lead does not
  // read the accounts (state null), but the shifts are read for everyone: «за 7 дней смен не было» holds for them too.
  if (person.now.quietDays === 0 || person.role === "owner") return { status: "away", words: "" };
  return { status: "away", words: `за ${person.now.quietDays} ${ruPlural(person.now.quietDays, "день", "дня", "дней")} смен не было` };
}

/** «смена сегодня до 18:10», «смена вчера до 07:31», «последняя смена 4 нояб.». */
function lastShiftWords(endedAt: string, now: number): string {
  const today = moscowDayOf(now);
  const day = moscowDayOf(endedAt);
  if (day === today) return `смена сегодня до ${formatTimeOfDay(endedAt)}`;
  if (day === addDays(today, -1)) return `смена вчера до ${formatTimeOfDay(endedAt)}`;
  return `последняя смена ${formatDay(endedAt)}`;
}

/** A share (0…1) as «31 %»; none is «—». */
export function shareText(share: number | null | undefined): string {
  return share === null || share === undefined || !Number.isFinite(share) ? "—" : formatPercent(share * 100);
}

/** `part / whole`, null without a whole. */
export function shareOf(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

/** What a change is against, exact (on hover): «к 26 окт. – 1 нояб., на то же время». */
export function versusTitle(period: ResolvedPeriod): string {
  return period.current ? `к ${period.previousLabel}, на то же время` : `к ${period.previousLabel}`;
}

/** «за эту неделю», «за 2–8 нояб.», «за 14 дней». */
export function periodWords(period: ResolvedPeriod): string {
  if (period.spec.kind === "week" && period.current) return "за эту неделю";
  if (period.spec.kind === "days") return `за ${period.days} дней`;
  return `за ${period.label}`;
}

/** «за неделю», «за 14 дней», «за 2–8 нояб.»: the short form in a header line. */
export function periodShort(period: ResolvedPeriod): string {
  if (period.spec.kind === "week" && period.current) return "за неделю";
  return periodWords(period);
}

/** The kinds of a sale: their names and colours (chart series, never a state). */
export const KINDS: ReadonlyArray<{ kind: SaleKind; label: string; one: string; color: string }> = [
  { kind: "ppv", label: "Платные сообщения", one: "Платное сообщение", color: "var(--ui-series-1)" },
  { kind: "tip", label: "Чаевые", one: "Чаевые", color: "var(--ui-series-2)" },
  { kind: "subscription", label: "Подписки", one: "Подписка", color: "var(--ui-series-3)" },
  { kind: "post", label: "Посты", one: "Пост", color: "var(--ui-series-4)" },
];

export const KIND_OF: Readonly<Record<SaleKind, (typeof KINDS)[number]>> = Object.fromEntries(KINDS.map((kind) => [kind.kind, kind])) as Record<SaleKind, (typeof KINDS)[number]>;

/** The same words as «Что продаёт → Цена» («Дешевле $10», С10). */
export const PRICE_WORDS: Readonly<Record<string, string>> = {
  upTo10: "дешевле $10",
  "10to25": "$10–25",
  "25to50": "$25–50",
  "50to100": "$50–100",
  over100: "от $100",
};

export const DELAY_WORDS: Readonly<Record<string, string>> = {
  under5m: "до 5 мин",
  "5to15m": "5–15 мин",
  "15to60m": "15–60 мин",
  "1to6h": "1–6 ч",
  over6h: "больше 6 ч",
};

/** «сб, 7 нояб.» of a Moscow day. A shift is said by `shiftWhen` (D12), never by its day and clock glued together. */
export function dayWords(day: string): string {
  return formatWeekdayDay(day);
}

/** «за эту неделю» → «За эту неделю». */
export function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ─────────────────────────────────────────────── The registry's words (registry.ts)

/** The role of a person of the registry, as the owner says it. */
export const PERSON_ROLE_WORD: Readonly<Record<string, string>> = {
  owner: "Владелец",
  team_lead: "Тимлид",
  chatter: "Чаттер",
  content_manager: "Контент-менеджер",
  contractor: "Подрядчик",
  agent: "Агент",
  service: "Служебный",
};

/** The registry's states, the owner's words: приглашён → оформлен → работает → ушёл. */
export const PERSON_STATE_WORD: Readonly<Record<string, string>> = {
  invited: "приглашён",
  set_up: "оформлен",
  working: "работает",
  left: "ушёл",
};

export const WEEKDAY_ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAY_ORDER)[number];
export const WEEKDAY_WORD: Readonly<Record<Weekday, string>> = { mon: "пн", tue: "вт", wed: "ср", thu: "чт", fri: "пт", sat: "сб", sun: "вс" };

const weekdayAt = (index: number): Weekday => WEEKDAY_ORDER[((index % 7) + 7) % 7]!;

/**
 * The given days in runs of the week, Monday first. `acrossSunday`: a run that holds Monday begins where it begins
 * before it («сб, вс, пн» is one run, first; not «пн» … «сб, вс»).
 */
function weekdayRuns(days: readonly string[], acrossSunday: boolean): Weekday[][] {
  const set = new Set(days);
  let first = 0;
  while (acrossSunday && first > -6 && set.has(weekdayAt(first)) && set.has(weekdayAt(first - 1))) first -= 1;
  const runs: Weekday[][] = [];
  for (let step = 0; step < 7; step += 1) {
    const day = weekdayAt(first + step);
    if (!set.has(day)) continue;
    const run = runs.at(-1);
    if (run && step > 0 && run.at(-1) === weekdayAt(first + step - 1)) run.push(day);
    else runs.push([day]);
  }
  return runs;
}

/** Runs in words: three days or more «first<through>last», fewer one by one. */
function runsWords(runs: readonly Weekday[][], word: (day: Weekday) => string, through: string): string {
  return runs.map((run) => (run.length >= 3 ? `${word(run[0]!)}${through}${word(run.at(-1)!)}` : run.map(word).join(", "))).join(", ");
}

const dayWord = (day: Weekday): string => WEEKDAY_WORD[day];

/** «пт→сб»: the night that ends on the morning of `day`. */
function nightOfWeekday(day: Weekday): string {
  return `${WEEKDAY_WORD[weekdayAt(WEEKDAY_ORDER.indexOf(day) - 1)]}→${WEEKDAY_WORD[day]}`;
}

/** «пн–пт», «пн, ср, пт», «пн–ср, сб»; every day — «каждый день»; none given — "". */
export function weekdaysWords(days: readonly string[] | null | undefined): string {
  if (!days || days.length === 0) return "";
  const set = new Set(days);
  if (WEEKDAY_ORDER.every((day) => set.has(day))) return "каждый день";
  return runsWords(weekdayRuns(days, false), dayWord, "–");
}

const NBSP = "\u00a0";

/** Before this minute of the Moscow day a slot begins in the night: on the morning of the calendar day it is set on. */
const NIGHT_START_BEFORE = 6 * 60;

/**
 * A start «HH:MM» before 06:00: a night slot. Its day of the week is the calendar day it BEGINS
 * (`apps/runtime/src/services/schedule-slots.ts`), so «сб» at 00:00–08:00 is the night from Friday into Saturday.
 */
export function isNightStart(start: string): boolean {
  const match = /^(\d{2}):(\d{2})$/.exec(start);
  return match !== null && Number(match[1]) * 60 + Number(match[2]) < NIGHT_START_BEFORE;
}

/** «пт→сб»: the night of a slot begun before 06:00 on the Moscow day `day` (a Saturday). */
export function nightWords(day: MoscowDay): string {
  return nightOfWeekday(weekdayAt(weekdayIndex(day)));
}

/**
 * A slot as the list and the card say it: «08:00–16:00», with its days «пн–пт» when they are set. A night slot (begun
 * before 06:00) on some days, not every day, names its nights too, so its days are not read as evenings:
 * «вт–сб · ночи пн→вт … пт→сб», «сб · ночь пт→сб», «вт, чт · ночи пн→вт, ср→чт»; its days run on across Sunday
 * («сб–пн · ночи пт→сб … вс→пн»). Every other slot's words are those of `weekdaysWords`.
 */
export function slotWords(slot: { start: string; end: string; weekdays: readonly string[] | null }): { hours: string; days: string } {
  const hours = `${slot.start}–${slot.end}`;
  const days = weekdaysWords(slot.weekdays);
  if (slot.weekdays === null || days === "" || days === "каждый день" || !isNightStart(slot.start)) return { hours, days };
  const runs = weekdayRuns(slot.weekdays, true);
  const count = runs.reduce((sum, run) => sum + run.length, 0);
  // No-break spaces in «ночи пн→вт … пт→сб»: a narrow line wraps it whole, never after «ночи» or at «…».
  return { hours, days: `${runsWords(runs, dayWord, "–")} · ${count === 1 ? "ночь" : "ночи"}${NBSP}${runsWords(runs, nightOfWeekday, `${NBSP}…${NBSP}`)}` };
}

/**
 * The Moscow days a slot begins on next, `count` of them at most: from the later of `from` (the day it holds from;
 * none or not a day — today) and `today`, on its days of the week (none set — every day). Pure.
 */
export function slotNextDays(weekdays: readonly string[] | null, from: string | null | undefined, today: MoscowDay, count: number): MoscowDay[] {
  const set = weekdays !== null && weekdays.length > 0 ? new Set(weekdays) : null;
  const first = from && isMoscowDay(from) && from > today ? from : today;
  const out: MoscowDay[] = [];
  for (let step = 0; out.length < count && step < count * 7; step += 1) {
    const day = addDays(first, step);
    if (set === null || set.has(weekdayAt(weekdayIndex(day)))) out.push(day);
  }
  return out;
}

/**
 * A night slot's next runs by their dates, for the form that sets it: «Ближайшие смены: ночь пн→вт (8 дек.
 * 00:00–08:00), вт→ср (9 дек.), ср→чт (10 дек.)». null — not a night slot, or it never runs.
 */
export function nightSlotPreview(
  slot: { start: string; end: string; weekdays: readonly string[] | null },
  from: string | null | undefined,
  today: MoscowDay,
  count = 3,
): string | null {
  if (!isNightStart(slot.start)) return null;
  const [first, ...rest] = slotNextDays(slot.weekdays, from, today, count);
  if (first === undefined) return null;
  const head = `${rest.length > 0 ? "Ближайшие смены" : "Ближайшая смена"}: ночь ${nightWords(first)} (${formatDay(first)} ${slot.start}–${slot.end})`;
  return head + rest.map((day) => `, ${nightWords(day)} (${formatDay(day)})`).join("");
}

/** A swap begun before 06:00 on the Moscow day `date`: «Это ночь сб→вс, 6 дек. 00:00–08:00 МСК»; null — not such a swap. */
export function nightSwapWords(date: string, start: string, end: string): string | null {
  if (!isMoscowDay(date) || !isNightStart(start)) return null;
  return `Это ночь ${nightWords(date)}, ${formatDay(date)} ${start}–${end} МСК`;
}

const LATIN: Readonly<Record<string, string>> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o",
  п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

/** A person's code from the name, as /OS and ledger write them: «Гриша» → «grisha», «Анна К.» → «anna-k». */
export function codeFromName(name: string): string {
  const latin = [...name.trim().toLowerCase()].map((letter) => LATIN[letter] ?? letter).join("");
  return latin.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/g, "");
}
