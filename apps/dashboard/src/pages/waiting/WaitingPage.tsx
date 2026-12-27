import { useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { CircleHelp, Search, X } from "lucide-react";
import { CircleCheck } from "@agency_hub_core/ui/icons";
import { WAITING_GROUPS, WAITING_PRODUCTS } from "@agency_hub_core/contracts";
import { Button, EmptyState, ErrorState, IconButton, Notice, SearchInput, Select, Skeleton } from "@agency_hub_core/ui";
import { groupOfAnchor, uncheckedWords } from "@agency_hub_core/ui/waiting/kinds";
import { useNotificationIncidents } from "@/api/adminNotifications";
import { useOwnerInbox } from "@/api/ownerInbox";
import { PageHeader } from "@/components/ui/PageHeader";
import { useListState } from "@/components/layout/ListHistory";
import { usePageFilter } from "@/components/layout/usePageFilter";
import { INBOX_SECTIONS, INBOX_VIEWS, inboxCount, inView, SECTION_NAMES, topicOf, withIncidentActivity, type InboxItem, type InboxView } from "@/lib/ownerInbox";
import { InboxSection } from "./InboxSection";
import { proposalLines } from "../people/PersonBlocks";
import { useOpenProposals } from "../people/registry";
import { useWaitingContext } from "./useWaitingContext";

const VIEW_NAMES: Record<InboxView, string> = {
  important: "Важное", review: "На контроле", notice: "Уведомления", team: "У команды", all: "Все",
};

function searchable(item: InboxItem) {
  const { matter } = item;
  if (!matter) return "кастомы к выдаче оплачены не отданы";
  const { owner, evidence } = matter;
  return [
    topicOf(item), matter.title, ...matter.pageLabels, item.product, SECTION_NAMES[item.section],
    owner.kind === "user" ? owner.displayName || owner.username : "",
    evidence.summary, evidence.name, evidence.publicationId, evidence.check, evidence.incidentId,
    matter.kind === "ledger.check" ? "ledger" : "", evidence.code, evidence.customCode,
  ].filter(Boolean).join(" ").toLowerCase();
}

/** The links from other products and older screens still open their group across all sections. */
export function WaitingPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const { page } = usePageFilter();
  const product = WAITING_PRODUCTS.find(({ id }) => location.hash === `#product-${id}`);
  const only = WAITING_GROUPS.find(({ id }) => id === groupOfAnchor(location.hash));
  const params = new URLSearchParams(location.search);
  const selected = params.get("view");
  const focus = selected === "risk" || selected === "decision" ? selected : null;
  const [query, setQuery] = useListState<string>("query", "");
  const [searchOpen, setSearchOpen] = useListState<boolean>("searchOpen", false);
  const searching = searchOpen || Boolean(query);
  const searchField = useRef<HTMLInputElement>(null);
  const [searchView, setSearchView] = useListState<InboxView>("searchView", "all");
  const { list, totals, now, items: open, unchecked, incomplete, unknown, pending } = useOwnerInbox();
  const signals = useNotificationIncidents({ status: "open", limit: 200 }, open.some(({ matter }) => matter?.kind === "incident.open"));
  const items = withIncidentActivity(open, signals.data?.items ?? [], now);
  const context = useWaitingContext(list.data?.matters ?? []);
  const proposals = useOpenProposals(items.some(({ matter }) => matter?.mine && matter.kind === "people.proposal_open"));
  const needle = query.trim().toLowerCase();
  const current = INBOX_VIEWS.find((view) => view === selected) ?? (product || only ? "all" : "important");
  const view = needle ? searchView : current;
  function matches(item: InboxItem) {
    if (!needle || searchable(item).includes(needle)) return true;
    const matter = item.matter;
    if (matter?.kind === "ledger.sale_question") return context.question(matter.evidence.questionId)?.question?.toLowerCase().includes(needle);
    if (matter?.kind === "people.proposal_open") return proposals.data?.proposals.some((one) =>
      one.personCode === matter.evidence.code && [one.reason, ...proposalLines(one)].join(" ").toLowerCase().includes(needle));
    return false;
  }
  const scoped = items.filter((item) => (!product || item.product === product.id) && (!only || item.group === only.id) && matches(item));
  const filtered = scoped.filter(({ matter }) => !page || (matter && (!matter.pageLabels.length || matter.pageLabels.includes(page))));
  const belongs = (item: InboxItem) => focus && !needle ? item.section === focus : inView(item.section, view);
  const visible = filtered.filter(belongs);
  const elsewhere = page ? inboxCount(scoped.filter(belongs)) - inboxCount(visible) : 0;
  const byView = (tab: InboxView) => inboxCount(filtered.filter((item) => inView(item.section, tab)));
  const tabCount = (tab: InboxView) => {
    if (!list.data || pending || tab === "all") return "";
    if (signals.isLoading && (tab === "review" || tab === "notice")) return "…";
    const count = byView(tab);
    return unknown ? `${count || ""}?` : String(count);
  };

  // The address already reflects a page choice while the router may still be rendering its old value.
  function go(tab: InboxView, hash = window.location.hash) {
    if (needle) {
      setSearchView(tab);
      if (hash === window.location.hash) return;
    }
    const search = new URLSearchParams(window.location.search);
    if (tab === "important" && !hash) search.delete("view");
    else search.set("view", tab);
    navigate({ search: search.toString(), hash });
  }
  function reset() {
    setQuery("");
    setSearchOpen(false);
    navigate({ search: "?page=all", hash: "" });
  }
  function refresh() {
    void list.refetch();
    void totals.refetch();
    if (proposals.isEnabled) void proposals.refetch();
    if (signals.isEnabled) void signals.refetch();
  }
  const warnings = [
    list.isError && list.data ? "Не удалось обновить очередь." : "",
    totals.isError ? "Часть проверок недоступна, число кастомов может быть неполным." : "",
    signals.isError ? "Время последних сбоев не удалось обновить." : "",
    incomplete ? `Показаны только первые ${list.data?.matters.length} записей.` : "",
    unchecked.length ? `Нет свежих данных по источникам — ${uncheckedWords(unchecked).join(", ")}.`
      : totals.data?.failed.length ? "Ответили не все источники." : "",
  ].filter(Boolean);
  const scopedView = Boolean(page || product || needle || only || focus);
  return (
    <div className="owner-queue">
      <PageHeader fresh={list.dataUpdatedAt ? {
        at: list.dataUpdatedAt, onRefresh: refresh, refreshing: list.isFetching || totals.isFetching || signals.isFetching || proposals.isFetching,
      } : undefined} />
      <div className="queue-bar" data-search={searching}>
        <Select className="queue-mobile-view" aria-label="Раздел очереди" value={view} onChange={(event) => go(event.target.value as InboxView)}>
          {INBOX_VIEWS.map((tab) => <option key={tab} value={tab}>{VIEW_NAMES[tab]} {tabCount(tab)}</option>)}
        </Select>
        <div className="queue-views" role="group" aria-label="Раздел очереди">
          {INBOX_VIEWS.map((tab) => (
            <button type="button" key={tab} aria-pressed={tab === view} onClick={() => go(tab)}>
              {VIEW_NAMES[tab]}
              {tabCount(tab) && <span>{tabCount(tab)}</span>}
            </button>
          ))}
        </div>
        <div className="queue-tools">
          <Select
            aria-label="Продукт"
            value={product?.id ?? ""}
            onChange={(event) => go(view, event.target.value ? `#product-${event.target.value}` : "")}
          >
            <option value="">Все продукты</option>
            {WAITING_PRODUCTS.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          </Select>
          <IconButton
            variant="secondary"
            className="queue-mobile-search"
            icon={searching ? X : Search}
            label={searching ? "Закрыть поиск" : "Искать во всех разделах"}
            aria-expanded={searching}
            onClick={() => {
              if (searching) { setSearchOpen(false); setQuery(""); }
              else { setSearchOpen(true); requestAnimationFrame(() => searchField.current?.focus()); }
            }}
          />
          <SearchInput
            ref={searchField}
            placeholder="Поиск в очереди"
            value={query}
            onChange={(text) => { setQuery(text); setSearchView("all"); }}
          />
        </div>
      </div>
      {(only || elsewhere > 0) && (
        <div className="queue-chips">
          {only && <button type="button" onClick={() => go(view, "")}>{only.title}<X size={14} /></button>}
          {elsewhere > 0 && <button type="button" className="ui-link" onClick={() => {
            const next = new URLSearchParams(window.location.search);
            next.set("page", "all");
            navigate({ search: next.toString(), hash: window.location.hash });
          }}>Ещё {elsewhere} на других страницах</button>}
        </div>
      )}
      {warnings.length > 0 && (
        <Notice tone="warning" role="status" action={<Button size="sm" onClick={refresh}>Повторить</Button>}>{warnings.join(" ")}</Notice>
      )}
      {list.isLoading || (signals.isLoading && (view === "review" || view === "notice")) || (!totals.data && totals.isLoading && !visible.length) ? (
        <div className="ui-card grid gap-5 p-6" aria-busy>
          {[0, 1, 2].map((key) => <Skeleton key={key} width="62%" height={26} />)}
        </div>
      ) : list.isError && !list.data ? (
        <ErrorState onRetry={refresh} retrying={list.isFetching} />
      ) : visible.length === 0 ? (
        <div className="ui-card" role="status">
          <EmptyState
            icon={scopedView ? Search : unknown ? CircleHelp : CircleCheck}
            title={scopedView ? "Ничего не найдено" : unknown ? "Нет задач в полученных данных"
              : view === "important" ? "Сейчас от вас ничего не требуется" : "В этом разделе пока пусто"}
            action={scopedView ? <button type="button" className="ui-link" onClick={reset}>Сбросить фильтры</button>
              : byView("review") > 0 && view !== "review"
                ? <button type="button" className="ui-link" onClick={() => go("review")}>На контроле · {byView("review")}</button>
                : undefined}
          />
        </div>
      ) : INBOX_SECTIONS.map((section) => (
        <InboxSection key={section} section={section} items={visible.filter((item) => item.section === section)}
          now={now} context={context} proposals={proposals.data?.proposals}
          onShowAll={focus === section && !needle ? () => go("important") : undefined} />
      ))}
    </div>
  );
}
