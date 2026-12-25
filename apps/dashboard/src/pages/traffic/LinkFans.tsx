import { useState } from "react";
import { Button, collidingFanNames, cx, ErrorState, Fan, fanNameCollides, SearchInput, TableSkeleton } from "@agency_hub_core/ui";
import { moscowToday } from "@agency_hub_core/look/moscow";
import { useOfLinkFans } from "@/api/ofLinkFans";
import { linkFansView } from "./linkFansView.js";
import type { LinkTarget } from "./trafficDays.js";

/**
 * «Фаны» of the page of one link: whom the link brought, as the last walk of
 * its lists saw them — the money first, then the newest. One line a fan; the
 * walk's date is said once, over the list.
 */
export function LinkFans({ pageId, linkKind, linkRef, pageLabel }: LinkTarget & { pageLabel: string | null }) {
  const [search, setSearch] = useState("");
  const fans = useOfLinkFans({ pageId, linkKind, linkRef });
  const body = (() => {
    if (!fans.data) return fans.isError ? <ErrorState onRetry={fans.refetch} /> : <TableSkeleton rows={4} columns={3} />;
    const view = linkFansView(fans.data.pages, pageLabel, moscowToday());
    if (view.neverRead) return <p className="text-15 text-ink-3">Список фанов этой ссылки ещё не читался</p>;
    const withMoney = view.lines.some((line) => line.money !== null);
    const colliding = collidingFanNames(view.lines);
    const matches = !search ? view.lines : view.lines.filter((line) => [line.name, line.username, line.fanRef].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
    return (
      <>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-3">
          <p className="text-14 text-ink-3">{view.head}</p>
          {view.lines.length > 0 && <SearchInput placeholder={view.more ? "Поиск среди загруженных" : "Имя или логин"} value={search} onChange={setSearch} />}
        </div>
        {matches.length === 0 && search && <p className="pb-3 text-15 text-ink-3">В загруженных строках совпадений нет.</p>}
        {view.lines.length > 0 && (
          <ul className={cx("tlf-list", !withMoney && "tlf-list-nomoney")}>
            {matches.map((line) => (
              <li key={line.key} className="tlf-line">
                <Fan
                  name={line.name}
                  username={line.username}
                  fanRef={line.fanRef}
                  showLogin={fanNameCollides(line, colliding)}
                  {...(line.href ? { href: line.href } : {})}
                  className="tlf-name"
                />
                <span className="tlf-since">
                  {line.since}
                  {line.left && <span className="ml-2">ушёл</span>}
                </span>
                {line.money !== null && (
                  <span className={cx("tlf-money", !line.money.startsWith("$") && "text-ink-3")}>{line.money}</span>
                )}
              </li>
            ))}
          </ul>
        )}
        {view.more && (
          <Button variant="ghost" size="sm" className="mt-2.5 -ml-2.5" loading={fans.isFetchingNextPage} onClick={() => void fans.fetchNextPage()}>
            {fans.isFetchingNextPage ? "Загружаем…" : view.more}
          </Button>
        )}
      </>
    );
  })();
  return (
    <section aria-label="Фаны">
      <h2 className="sr-only">Фаны</h2>
      {body}
    </section>
  );
}
