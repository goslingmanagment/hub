import { FANSLY_PAUSE_MIN_MS } from "@agency_hub_core/shared";
import { Link } from "react-router";
import { useAdminConfig } from "@/api/adminConfig";
import { Card, Skeleton } from "@agency_hub_core/ui";
import { formatCount } from "@agency_hub_core/look/format";
import { ConfigEditor } from "@/pages/settings/ConfigurationEditors";
import { RunningCell } from "@/pages/settings/ConfigurationTab";
import { ReadFailed } from "../shared.js";

const KEY = "fanslyDefaultDelayMs";

/**
 * «Пауза между запросами Fansly»: the one business setting of the screen. The value
 * and the editor are the ones of «Все параметры», unchanged: the same key, version,
 * draft, conflict and the second press with «2 500 → 3 000» and its risk.
 */
export function FanslyPauseCard({ filteredPage }: { filteredPage: string | null }) {
  const config = useAdminConfig();
  const item = config.data?.subsystems.flatMap((subsystem) => subsystem.items).find((entry) => entry.key === KEY);
  return (
    <Card
      id={`config-${KEY}`}
      tabIndex={-1}
      title="Пауза между запросами Fansly"
      description={(
        <>
          Одна настройка для всех страниц Fansly: наименьшая пауза между двумя запросами одной страницы.
          {filteredPage && <> Фильтр {filteredPage} на неё не влияет.</>}
        </>
      )}
    >
      <div className="grid gap-4">
        {!item ? (
          config.isLoading ? <Skeleton width={320} /> : <ReadFailed onRetry={config.refetch}>Hub не ответил.</ReadFailed>
        ) : (
          <div className="sys-pause-grid">
            <div className="grid max-w-[520px] gap-1">
              <span className="text-ink-2">Сейчас</span>
              <span className="sys-pause-value">
                {!item.drift && item.running.length > 0 && item.running.every((entry) => entry.state !== "unknown") && typeof item.running[0]?.value === "number"
                  ? `${formatCount(item.running[0].value)} мс`
                  : <><RunningCell item={item} /> мс</>}
              </span>
              <p className="cell-second">
                Не меньше {formatCount(FANSLY_PAUSE_MIN_MS)} мс: это правило владельца, меньше сервер не примет.
                К каждой паузе добавляется случайная надбавка от 0 до 20 %.
              </p>
            </div>
            <ConfigEditor item={item} />
          </div>
        )}
        <Link to={`/system/dev#config-${KEY}`} className="ui-link justify-self-start text-14">Все параметры</Link>
      </div>
    </Card>
  );
}
