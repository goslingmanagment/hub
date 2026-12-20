import type { AccountShiftNumbersResponse, KernelOperationResponse } from "@agency_hub_core/contracts";
import { formatCount, formatMills } from "@agency_hub_core/ui/format";
import { formatPace, formatReplyMedian, PACE_HINT, perHourMills, shiftPace } from "@/shared/metrics";

export type Stats = KernelOperationResponse<"accountShiftJournal">["stats"];
type Numbers = AccountShiftNumbersResponse["period"];
export type Days = 7 | 30;
const decimal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const percent = (n: number) => decimal.format(n) + "%";
const ratio = (a: number, b: number) => b > 0 ? 100 * a / b : null;

interface Definition {
  title: string;
  hint: string;
  format: (value: number) => string;
  change: "higher" | "lower" | "neutral";
  points?: boolean;
}

export const metrics = {
  sales: { title: "Продажи", format: formatMills, change: "higher",
    hint: "Ваши продажи по правилу Hub после комиссии площадки, включая продажи вне смен. Суммы отчётов и начисления показаны отдельно." },
  pace: { title: "Темп за 10 мин", format: formatPace, change: "higher", hint: PACE_HINT },
  reply: { title: "Медиана ответа", format: formatReplyMedian, change: "lower",
    hint: "Середина всех времён ожидания ответа за выбранный период. Половина ответов пришла быстрее, половина медленнее." },
  ppv: { title: "Выкуп PPV", format: percent, change: "higher", points: true,
    hint: "Купленные платные сообщения из всех отправленных лично. Без массовых рассылок." },
  hour: { title: "Продажи в час", format: formatMills, change: "higher", hint: "Продажи смен за час работы без пауз. Продажи вне смен здесь не учитываются." },
  paying: { title: "Платящие фаны", format: formatCount, change: "higher", hint: "Фаны, которые заплатили на странице после вашего сообщения до конца смены. Каждый учтён один раз на странице." },
  avg: { title: "Средний чек", format: formatMills, change: "higher", hint: "Продажи после комиссии в среднем на одну покупку." },
  messages: { title: "Сообщения", format: formatCount, change: "neutral", hint: "Видимые фанам личные сообщения во всех ваших сменах. Без рассылок." },
  waiting: { title: "Без ответа", format: decimal.format, change: "lower", hint: "Сколько фанов в среднем за завершённую смену написали и не получили ответ до её конца. Включает прощания." },
  chats: { title: "Фаны в чатах", format: formatCount, change: "neutral", hint: "Скольким разным фанам вы написали в выбранный период. Считаем отдельно по страницам." },
  orders: { title: "Покупки", format: formatCount, change: "higher", hint: "Число продаж по правилу Hub в сменах и вне смен." },
  ai: { title: "ИИ без правки", format: percent, change: "neutral", points: true, hint: "Доля ваших текстов, отправленных без правки подсказки ИИ. Служебные приветствия не входят." },
  fanRate: { title: "Конверсия", format: percent, change: "higher", points: true, hint: "Доля платящих среди фанов, которым вы написали. Оплата после вашего сообщения на той же странице до конца смены." },
} satisfies Record<string, Definition>;

export type Metric = keyof typeof metrics;
export const keys = Object.keys(metrics) as Metric[];
export const defaults: Metric[] = ["sales", "pace", "reply", "ppv"];
export type Values = Record<Metric, number | null>;
export type Point = { date: string; values: Values; shifts: Stats["shifts"] };

export const display = (id: Metric, amount: number | null) => amount === null ? "—" : metrics[id].format(amount);

function values(sales: number, orders: number, hour: number | null, group?: Pick<Numbers, "numbers" | "quality">): Values {
  const n = group?.numbers;
  return {
    sales, orders, hour, avg: orders ? Math.round(sales / orders) : null,
    pace: shiftPace(n), reply: n?.replyMedianSeconds ?? null,
    ppv: n ? ratio(n.ppvBought, n.ppvSent) : null,
    paying: n?.fansPaid ?? null, messages: n?.messages ?? null,
    waiting: group?.quality.unansweredAtEnd ?? null, chats: n?.fansWritten ?? null,
    ai: n ? ratio(n.aiUnedited, n.textMessages) : null,
    fanRate: n ? ratio(n.fansPaid, n.fansWritten) : null,
  };
}

export function asPeriod(stats: Stats, answer: AccountShiftNumbersResponse | undefined) {
  const { totals } = stats;
  const daily: Point[] = stats.daily.map((day) => {
    const shifts = stats.shifts.filter((one) => one.date === day.date);
    const sales = day.salesNetMills;
    const orders = shifts.reduce((sum, item) => sum + item.sales.length, 0)
      + (stats.withoutShift?.filter((item) => item.date === day.date).length ?? 0);
    const hour = perHourMills(sales - (day.withoutShiftNetMills ?? 0), day.workedMinutes);
    return { date: day.date, shifts, values: values(sales, orders, hour, answer?.daily?.find((one) => one.date === day.date)) };
  });
  return { values: values(totals.salesNetMills, totals.sales, totals.perHourMills, answer?.period), daily };
}

export type Period = ReturnType<typeof asPeriod>;

/** Percentage points for a share, relative changes for the other readings. Zero is never a denominator. */
export function movement(id: Metric, now: number | null, before: number | null) {
  const metric: Definition = metrics[id];
  if (now === null || before === null || (!metric.points && before <= 0)) return null;
  const diff = (now - before) * (metric.points ? 1 : 100 / before);
  const rounded = Math.round(diff * 10) / 10;
  if (rounded === 0) return { text: "0" + (metric.points ? " п.п." : "%"), tone: "neutral" };
  const sign = rounded > 0 ? "+" : "−";
  const text = sign + decimal.format(Math.abs(rounded)) + (metric.points ? " п.п." : "%");
  const good = metric.change === "lower" ? rounded < 0 : rounded > 0;
  return { text, tone: metric.change === "neutral" ? "neutral" : good ? "good" : "bad" };
}
