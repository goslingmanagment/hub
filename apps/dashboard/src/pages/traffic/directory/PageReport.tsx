import { Clock3 } from "lucide-react";
import { Coverage } from "./Coverage";
import { Calendar } from "./Calendar";
import { Compare } from "./Compare";
import { Trend } from "./Trend";
import { MetricStrip } from "./MetricStrip";
import type { PageData } from "./pageMetrics";
import type { usePeriod } from "./Period";
import type { Navigation } from "./directory";

export function PageReport({ data, period, params, update }: Navigation & {
  data: PageData; period: ReturnType<typeof usePeriod>;
}) {
  const field = data.fields.find((item) => item.key === params.get("m")) ?? data.fields[0]!;
  const point = data.dates.span > 1 ? data.slots.findIndex((slot) => slot.date === params.get("day")) : -1;
  const props = { data, field, params, update, point };
  if (data.fields.every(({ key }) => data.series[key]!.now.value === null)) {
    const today = data.dates.today === data.dates.end;
    const week = data.dates.span === 7 && !period.offset;
    return (
      <div className="tr-empty tf-waiting" role="status">
        <Clock3 size={22} aria-hidden />
        <strong>{today ? "За сегодня ещё нет данных по ссылкам" : "Нет данных по ссылкам за этот период"}</strong>
        <div>
          {today && <button type="button" className="link" onClick={() => period.range(1, 1)}>Посмотреть вчера</button>}
          <button type="button" className="link" onClick={() => period.range(week ? 28 : 7, 0)}>
            {week ? "Последние 28 дней" : "Последние 7 дней"}
          </button>
        </div>
      </div>
    );
  }
  return (
    <>
      <MetricStrip {...props} />
      {data.onlyFans ? <Coverage key={data.dates.from} report={data.onlyFans} />
        : data.fields.some(({ key }) => data.series[key]!.now.partial || data.series[key]!.before.partial) &&
          <div className="tf-coverage">Данные за часть дней недоступны. Неполные итоги отмечены пунктиром.</div>}
      {period.view === "days" ? <Calendar {...props} /> : (
        <div className="tf-overview">
          <Trend {...props} />
          <Compare {...props} />
        </div>
      )}
    </>
  );
}
