import { StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";

/** When the current subset is empty, the user can keep the search and
 * widen just that filter. A search with no hits still offers a clean reset. */
export function SearchFallback({ title, count, label = "Показать совпадения", widen, reset }: {
  title: string;
  count: number;
  label?: string;
  widen: () => void;
  reset: () => void;
}) {
  return (
    <StatusPanel title={title} action={
      <button type="button" className="btn btn-sm" onClick={count ? widen : reset}>
        {count ? `${label} · ${count}` : "Сбросить фильтры"}
      </button>
    } />
  );
}
