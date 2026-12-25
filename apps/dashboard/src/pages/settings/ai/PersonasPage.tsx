import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { Plus } from "lucide-react";
import type { AdminAiPersona } from "@agency_hub_core/contracts";
import { pathSegment } from "@agency_hub_core/ui/path";
import { useAdminAiPersonaOpeners, useAdminAiPersonas } from "@/api/adminAiPersonas";
import { useListState } from "@/components/layout/ListHistory";
import { Bar, EmptyState, ErrorState, LinkButton, Menu, QueryNotice, SearchInput, Segmented, Skeleton, TableSkeleton } from "@agency_hub_core/ui";
import { Initials } from "@/components/ui/Initials";
import { PageHeader } from "@/components/ui/PageHeader";
import { SearchFallback } from "@/components/ui/SearchFallback";
import { formatMomentAgo } from "@agency_hub_core/look/format";
import { ArchivePersonaConfirm } from "./ArchivePersonaConfirm.js";

export function personaRoute(key: string, tab?: "openers"): string {
  return `/settings/ai/personas/${pathSegment(key)}${tab ? `?tab=${tab}` : ""}`;
}

/** «7 из 8 включены»: the persona's own openers read, the same cache as its page. */
function OpenersCell({ persona }: { persona: AdminAiPersona }) {
  const { data, isLoading, isError } = useAdminAiPersonaOpeners(persona.key);
  if (isLoading) return <Skeleton width={110} />;
  if (isError && !data) return <span className="ui-table__muted">Hub не ответил</span>;
  const openers = data?.openers ?? [];
  const to = personaRoute(persona.key, "openers");
  if (openers.length === 0) return <Link to={to} className="settings-link text-ink-2">Текстов нет: Hi пишет сам</Link>;
  const enabled = openers.filter((opener) => opener.enabled).length;
  return (
    <Link to={to} className="settings-link inline-flex items-center gap-3">
      <Bar tone="accent" className="h-1.5 w-[clamp(50px,7vw,128px)]" value={enabled} max={openers.length} />
      {enabled} из {openers.length} включено
    </Link>
  );
}

/**
 * «Персоны»: the images the AI answers in. The owner writes them, chatters pick
 * them. Active first, the archive after its own line (design/screens/settings.md §2).
 */
export function PersonasPage() {
  const query = useAdminAiPersonas();
  const navigate = useNavigate();
  const [archiving, setArchiving] = useState<AdminAiPersona | null>(null);
  const personas = query.data?.personas ?? [];
  const [cut, setCut] = useListState<"active" | "archive" | null>("cut", null);
  const [search, setSearch] = useListState<string>("search", "");
  const term = search.trim().toLowerCase();
  const matches = personas.filter((persona) => [persona.displayName, persona.key].join(" ").toLowerCase().includes(term));
  const active = matches.filter((persona) => persona.status === "active");
  const archived = matches.filter((persona) => persona.status !== "active");

  const group = cut ?? (personas.some((persona) => persona.status === "active") ? "active" : "archive");
  const shown = group === "active" ? active : archived;

  const header = (
    <PageHeader
      actions={<LinkButton variant="primary" icon={Plus} to="/settings/ai/new-persona">Новая персона</LinkButton>}
      fresh={query.dataUpdatedAt ? { at: query.dataUpdatedAt, onRefresh: () => void query.refetch(), refreshing: query.isFetching } : undefined}
    />
  );

  if (query.isLoading && !query.data) {
    return <>{header}<div className="ui-card"><TableSkeleton rows={4} columns={3} /></div></>;
  }
  if (!query.data) {
    return (
      <>
        {header}
        <div className="stack"><ErrorState onRetry={query.refetch}>Список персон не пришёл. Это не значит, что их нет.</ErrorState></div>
      </>
    );
  }
  if (personas.length === 0) {
    return (
      <>
        {header}
        <div className="stack">
          <EmptyState title="Персон пока нет" action={<LinkButton variant="primary" size="sm" to="/settings/ai/new-persona">Новая персона</LinkButton>}>
            Добавьте первую: её смогут выбрать чаттеры в своих приложениях.
          </EmptyState>
        </div>
      </>
    );
  }

  const row = (persona: AdminAiPersona) => {
    const isActive = persona.status === "active";
    return (
      <tr key={persona.key}>
        <td>
          <Link to={personaRoute(persona.key)} className="settings-link hub-person">
            <Initials name={persona.displayName} />
            <span>{persona.displayName}<small className="hub-meta">{persona.key} · версия {persona.version}</small></span>
          </Link>
        </td>
        <td>{isActive ? <OpenersCell persona={persona} /> : <span className="ui-table__muted">—</span>}</td>
        <td className="ui-table__muted">{formatMomentAgo(persona.updatedAt)}</td>
        <td>
          <div className="settings-actions">
            <Menu
              label={`Действия с персоной ${persona.displayName}`}
              items={isActive ? [
                { label: "Изменить", onSelect: () => navigate(personaRoute(persona.key)) },
                { label: "Первые сообщения", onSelect: () => navigate(personaRoute(persona.key, "openers")) },
                { label: "В архив", danger: true, onSelect: () => setArchiving(persona) },
              ] : [{ label: "Посмотреть", onSelect: () => navigate(personaRoute(persona.key)) }]}
            />
          </div>
        </td>
      </tr>
    );
  };

  return (
    <>
      {header}
      <div className="stack">
        <QueryNotice error={query.isError} stale at={query.dataUpdatedAt} retry={query.refetch} />
        <div className="ui-card">
          <div className="ui-card__head hub-filters">
            <Segmented label="Статус персоны" value={group} onChange={setCut} options={[
              { value: "active", label: "Активные", count: active.length },
              { value: "archive", label: "Архив", count: archived.length },
            ]} />
            <SearchInput placeholder="Название или внутреннее имя" value={search} onChange={setSearch} />
          </div>
          {shown.length === 0 ? (
            <SearchFallback
              title={term ? "Ничего не найдено в этой группе" : group === "archive" ? "Архив пуст" : "Нет активных персон"}
              count={matches.length}
              label={group === "active" ? "Открыть архив" : "Показать активных"}
              widen={() => setCut(group === "active" ? "archive" : "active")}
              reset={() => { setSearch(""); setCut(null); }}
            />
          ) : (
            <div className="ui-table-wrap">
              <table className="ui-table hub-personas">
                <thead>
                  <tr>
                    <th>Персона</th>
                    <th>Первые сообщения</th>
                    <th>Изменена</th>
                    <th><span className="sr-only">Действия</span></th>
                  </tr>
                </thead>
                <tbody>{shown.map(row)}</tbody>
              </table>
            </div>
          )}
        </div>
      </div>
      {archiving && <ArchivePersonaConfirm persona={archiving} onClose={() => setArchiving(null)} />}
    </>
  );
}
