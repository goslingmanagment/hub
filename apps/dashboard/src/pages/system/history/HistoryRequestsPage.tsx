import { useSearchParams } from "react-router";
import { useAgentHydrationRequests } from "@/api/agentHydration";
import { usePageFilter } from "@/components/layout/usePageFilter";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { PageHeader } from "@/components/ui/PageHeader";
import { freshOf, OfapiOffBanner, OfapiUnknownNotice, useOfapi } from "../shared.js";
import { AgentRequestsCard, HYDRATION_STATE_FILTERS } from "./AgentRequestsCard.js";
import { EngineRequestsCard } from "./EngineRequestsCard.js";

/** «Заявки на историю»: what waits for a decision and what already was (design/screens/system.md §5). */
export function HistoryRequestsPage() {
  const [search, setSearch] = useSearchParams();
  const filter = usePageFilter();
  const ofapi = useOfapi();
  const raw = search.get("state");
  const state = HYDRATION_STATE_FILTERS.some((entry) => entry.value === raw) ? raw! : "requested";
  // The same read the card makes: the header's freshness and refresh.
  const list = useAgentHydrationRequests({ ...(state === "all" ? {} : { state }), limit: filter.page ? 200 : 50 });

  const setState = (value: string) => {
    const next = new URLSearchParams(search);
    if (value === "requested") next.delete("state");
    else next.set("state", value);
    setSearch(next);
  };
  const filterControl = (
    <div className="hub-filters hub-hydration-filter">
      <Segmented label="Отбор заявок агентов" value={state} onChange={setState} options={[
        { value: "requested", label: "Ждут решения" },
        { value: "all", label: "Все" },
      ]} />
      <select aria-label="Другое состояние заявки" className="select sys-select" value={state === "requested" || state === "all" ? "" : state}
        onChange={(event) => setState(event.currentTarget.value)}>
        <option disabled value="">По состоянию</option>
        {HYDRATION_STATE_FILTERS.filter((entry) => !["requested", "all"].includes(entry.value)).map((entry) => (
          <option key={entry.value} value={entry.value}>{entry.label}</option>
        ))}
      </select>
    </div>
  );

  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={freshOf(list)} />
      {ofapi.status === "off" && (
        <OfapiOffBanner>Заявки OnlyFans одобрить нельзя: чтение идёт через него. Отклонить можно.</OfapiOffBanner>
      )}
      <OfapiUnknownNotice ofapi={ofapi} />

      {filter.page && (
        <p className="table-toolbar-note">
          Показаны заявки {filter.page}.{" "}
          <button type="button" className="link" onClick={() => filter.select(null)}>Показать все страницы</button>
        </p>
      )}
      <AgentRequestsCard state={state} filterControl={filterControl} pageLabel={filter.page} ofapi={ofapi} onShowAllPages={() => filter.select(null)} />
      <EngineRequestsCard pageLabel={filter.page ?? undefined} />

      <Disclosure label="Как это считается">
        <p>
          Заявку подаёт ИИ-агент. На OnlyFans чтение стоит кредиты и может пометить чат прочитанным, поэтому нужно ваше решение
          или автоматическая политика. На Fansly историю читает сбор данных в своём темпе. Причину заявки Hub хранит только отпечатком.
        </p>
      </Disclosure>
    </div>
  );
}
