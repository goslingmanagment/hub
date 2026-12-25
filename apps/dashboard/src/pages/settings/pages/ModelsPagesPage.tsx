import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import { Plus } from "lucide-react";
import type { AssignedPage, ModelListItem } from "@agency_hub_core/contracts";
import { useAdminConnections, useSyncEnginePages, useSyncOverview } from "@/api/adminSync";
import { useAdminForbiddenWords } from "@/api/forbiddenWords";
import { useAdminModels, useAdminPages, useAdminReorderModels } from "@/api/adminPages";
import { useAdminUsers } from "@/api/adminUsers";
import { useOfapiStatusQuery } from "@/api/waiting";
import { useListState } from "@/components/layout/ListHistory";
import { Button, Card, Disclosure, EmptyState, ErrorState, LinkButton, Notice, SearchInput, Segmented, Select, Skeleton, staleDataText } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { SearchFallback } from "@/components/ui/SearchFallback";
import { buildPageSectionRoute } from "@/lib/navigation";
import { toastError } from "@agency_hub_core/ui/settingsFeedback";
import { useEngineStatusOf } from "../engine/useEngineStatusOf.js";
import { CreateModelModal } from "../CreateModelModal.js";
import { CreatePageModal } from "../CreatePageModal.js";
import { EditModelModal } from "../EditModelModal.js";
import { EditPageModal } from "../EditPageModal.js";
import { AddPageWindow } from "./AddPageWindow.js";
import { ForbiddenWordsWindow } from "./ForbiddenWordsWindow.js";
import { ModelCard } from "./ModelCard.js";
import { DeleteModelConfirm, DeletePageConfirm } from "./PageConfirms.js";
import { pageCollection } from "./pageCollection.js";
import { modelGroups, workersByPage } from "./pagesView.js";
import { UnfinishedConnections } from "./UnfinishedConnections.js";

/** How long a page reached by its anchor keeps its soft background. */
const FLASH_MS = 2_000;

/** The page an anchor `#page-<label>` points at: scrolled to and lit for two seconds. */
function useAnchoredPage(ready: boolean): string | null {
  const { hash } = useLocation();
  const [lit, setLit] = useState<string | null>(null);
  useEffect(() => {
    if (!ready || !hash.startsWith("#page-")) return;
    const label = decodeURIComponent(hash.slice("#page-".length));
    const row = document.getElementById(`page-${label}`);
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    setLit(label);
    const timer = window.setTimeout(() => setLit(null), FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [hash, ready]);
  return lit;
}

function CatalogSkeleton() {
  return (
    <div className="stack" aria-hidden="true">
      {[3, 2].map((rows, index) => (
        <Card key={index} title={<Skeleton width={140} />} description={<Skeleton width={80} />}>
          <div className="space-y-4">
            {Array.from({ length: rows }, (_, row) => (
              <div key={row} className="flex gap-6"><Skeleton width={120} /><Skeleton width={110} /><Skeleton width={160} /></div>
            ))}
          </div>
        </Card>
      ))}
    </div>
  );
}

/**
 * «Модели и страницы»: what the agency consists of. Models with their pages, each
 * page's collection in one word and who works on it, and the pages begun and not
 * finished. Owner only; no page filter, no period (design/screens/settings.md §1).
 */
export function ModelsPagesPage() {
  const pagesQuery = useAdminPages();
  const modelsQuery = useAdminModels();
  const connectionsQuery = useAdminConnections();
  const overviewQuery = useSyncOverview();
  const engineQuery = useSyncEnginePages();
  const engineStatusOf = useEngineStatusOf();
  const usersQuery = useAdminUsers();
  const ofapiQuery = useOfapiStatusQuery("owner");
  const reorder = useAdminReorderModels();
  const forbiddenQuery = useAdminForbiddenWords();
  const [forbiddenOf, setForbiddenOf] = useState<string | null>(null);

  const [adding, setAdding] = useState<{ modelSlug?: string } | null>(null);
  const [create, setCreate] = useState<{ modelSlug?: string } | null>(null);
  const [showCreateModel, setShowCreateModel] = useState(false);
  const [editModel, setEditModel] = useState<ModelListItem | null>(null);
  const [deleteModel, setDeleteModel] = useState<ModelListItem | null>(null);
  const [editPage, setEditPage] = useState<AssignedPage | null>(null);
  const [deletePage, setDeletePage] = useState<AssignedPage | null>(null);

  const pages = pagesQuery.data;
  const models = modelsQuery.data;
  const modelList = models ?? [];
  const modelsUnavailable = !models;
  const { hash } = useLocation();
  const [cut, setCut] = useListState<"all" | "attention">("cut", "all");
  const [platform, setPlatform] = useListState<string>("platform", "");
  const [query, setQuery] = useListState<string>("query", "");
  const term = query.trim().toLowerCase();
  const filtered = cut !== "all" || !!platform || !!term;
  const reset = () => { setCut("all"); setPlatform(""); setQuery(""); };
  // An incoming anchor must reveal its target, even after filtering this same catalog.
  useEffect(() => { if (hash.startsWith("#page-")) reset(); }, [hash]);
  const lit = useAnchoredPage(pages !== undefined && !filtered);
  const workersOf = useMemo(() => workersByPage(usersQuery.data), [usersQuery.data]);

  const collectionOf = (page: AssignedPage) => pageCollection(page, {
    overview: overviewQuery.data,
    overviewFailed: overviewQuery.isError,
    engineStatusOf,
    connection: connectionsQuery.data?.find((connection) => connection.label === page.label),
    connectionsFailed: connectionsQuery.isError,
    ofapi: ofapiQuery.status,
    ofapiLoading: ofapiQuery.isLoading,
  });

  const refetchAll = () => {
    void pagesQuery.refetch();
    void modelsQuery.refetch();
    void connectionsQuery.refetch();
    void overviewQuery.refetch();
    void engineQuery.refetch();
    void usersQuery.refetch();
    ofapiQuery.refetch();
  };
  const refreshing = pagesQuery.isFetching || modelsQuery.isFetching || usersQuery.isFetching;

  async function moveModel(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= modelList.length || reorder.isPending) return;
    const current = modelList[index]!;
    const neighbor = modelList[target]!;
    if (typeof current.sortOrder !== "number" || typeof neighbor.sortOrder !== "number") {
      toastError("Порядок моделей недоступен. Обновите экран.");
      return;
    }
    try {
      await reorder.mutateAsync([
        { slug: current.slug, sortOrder: neighbor.sortOrder },
        { slug: neighbor.slug, sortOrder: current.sortOrder },
      ]);
    } catch {
      // Two requests are not atomic: say so honestly.
      toastError("Порядок мог измениться наполовину. Обновите экран и проверьте порядок.");
    }
  }

  const addPageDisabled = modelsUnavailable || modelList.length === 0;
  const header = (
    <PageHeader
      actions={(
        <>
          {models !== undefined && modelList.length === 0 && <span className="text-14 text-ink-2">Сначала добавьте модель</span>}
          <Button icon={Plus} onClick={() => setShowCreateModel(true)}>Новая модель</Button>
          <Button variant="primary" icon={Plus} disabled={addPageDisabled} onClick={() => setAdding({})}>Добавить страницу</Button>
        </>
      )}
      fresh={pagesQuery.dataUpdatedAt ? { at: pagesQuery.dataUpdatedAt, onRefresh: refetchAll, refreshing } : undefined}
    />
  );

  if (pagesQuery.isLoading) return <>{header}<CatalogSkeleton /></>;
  if (!pages) {
    return (
      <>
        {header}
        <div className="stack"><ErrorState onRetry={refetchAll}>Список страниц не пришёл. Это не значит, что страниц нет.</ErrorState></div>
      </>
    );
  }

  const groups = modelGroups(modelList, pages);
  const collections = new Map(pages.map((page) => [page.label, collectionOf(page)]));
  const loginPages = pages.filter((page) => page.platform === "fansly" && collections.get(page.label)?.kind === "login").map((page) => page.label);

  const attention = (page: AssignedPage) => {
    const status = collections.get(page.label);
    return status?.word?.tone === "danger" || status?.word?.tone === "warning" || status?.action === "login";
  };
  const platforms = [
    { key: "fansly", title: "Fansly" }, { key: "onlyfans", title: "OnlyFans" }, { key: "telegram", title: "Telegram" },
  ].filter((option) => option.key === platform || pages.some((page) => page.platform === option.key));
  const found = pages.filter((page) => !term || [
    page.label, page.username, page.displayName, page.modelName, page.modelSlug,
    ...(workersOf?.(page.label) ?? []).map((worker) => worker.username),
  ].join(" ").toLowerCase().includes(term));
  const matching = new Set(found.filter((page) => !platform || page.platform === platform));
  const count = (test: (page: AssignedPage) => boolean) => [...matching].filter(test).length;
  const visible = groups.flatMap((group, index) => {
    if (!filtered) return [{ group, index, total: group.pages.length }];
    const rows = group.pages.filter((page) => matching.has(page) && (cut === "all" || attention(page)));
    const emptyModel = !group.pages.length && !platform && cut === "all" && [group.name, group.slug].join(" ").toLowerCase().includes(term);
    return rows.length || emptyModel ? [{ group: { ...group, pages: rows }, index, total: group.pages.length }] : [];
  });

  const forbidden = forbiddenQuery.data?.models.find((entry) => entry.modelSlug === forbiddenOf);

  // One quiet notice for every part that did not come (no more than two notices with the login one).
  const partial: string[] = [];
  if (pagesQuery.isError) partial.push(staleDataText(pagesQuery.dataUpdatedAt));
  if (modelsQuery.isError && !models) partial.push("Список моделей не загрузился: добавлять и изменять страницы пока нельзя.");
  if ((connectionsQuery.isError && !connectionsQuery.data) || (overviewQuery.isError && !overviewQuery.data)) partial.push("Состояние сбора не загрузилось.");
  if (usersQuery.isError && !usersQuery.data) partial.push("Список сотрудников не загрузился.");

  return (
    <>
      {header}
      <div className="stack">
        <div className="settings-notices">
          {loginPages.length === 1 && (
            <Notice
              tone="danger"
              action={<LinkButton size="sm" to={buildPageSectionRoute(loginPages[0]!, "browser-login")}>Войти в Fansly</LinkButton>}
            >
              {loginPages[0]}: Fansly просит войти заново. Новые сообщения не приходят.
            </Notice>
          )}
          {loginPages.length > 1 && (
            <Notice tone="danger">
              Нужен вход на {loginPages.length} страницах:{" "}
              {loginPages.map((label, index) => (
                <span key={label}>
                  <Link to={buildPageSectionRoute(label, "browser-login")} className="ui-link">{label}</Link>
                  {index < loginPages.length - 1 ? ", " : "."}
                </span>
              ))}
            </Notice>
          )}
          {partial.length > 0 && (
            <Notice tone="warning" role="alert" action={<Button size="sm" onClick={refetchAll}>Повторить</Button>}>
              {partial.join(" ")}
            </Notice>
          )}
        </div>

        {!modelsUnavailable && modelList.length === 0 && (
          <EmptyState
            title="Моделей пока нет"
            action={<Button variant="primary" size="sm" onClick={() => setShowCreateModel(true)}>Новая модель</Button>}
          >
            Добавьте модель, потом подключите к ней страницы.
          </EmptyState>
        )}

        <UnfinishedConnections />
        {groups.length > 0 && (
          <div className="hub-filters">
            <Segmented label="Показать страницы" value={cut} onChange={setCut} options={[
              { value: "all", label: "Все", count: matching.size },
              { value: "attention", label: "Есть проблемы", count: count(attention) },
            ]} />
            <Select className="hub-platform-choice" aria-label="Площадка" value={platform} onChange={(event) => setPlatform(event.target.value)}>
              <option value="">Все площадки</option>
              {platforms.map((option) => <option key={option.key} value={option.key}>{option.title}</option>)}
            </Select>
            <SearchInput placeholder="Модель, страница или логин" value={query} onChange={setQuery} />
          </div>
        )}
        {filtered && visible.length === 0 && (
          <SearchFallback
            title="Нет подходящих страниц"
            count={term ? found.length : 0}
            widen={() => { setCut("all"); setPlatform(""); }}
            reset={reset}
          />
        )}
        {visible.map(({ group, index, total }) => (
          <ModelCard
            key={group.slug}
            group={group}
            total={total}
            canMove={!filtered && modelList.length > 1}
            first={index === 0}
            last={index >= modelList.length - 1}
            reorderPending={reorder.isPending}
            modelsUnavailable={modelsUnavailable}
            highlighted={lit}
            collectionOf={(page) => collections.get(page.label)!}
            workersOf={workersOf}
            onMove={(direction) => void moveModel(index, direction)}
            onAddPage={() => setAdding({ modelSlug: group.slug })}
            forbiddenWords={forbiddenQuery.data?.models.find((entry) => entry.modelSlug === group.slug)?.words.length ?? null}
            onForbiddenWords={() => setForbiddenOf(group.slug)}
            onRename={() => group.model && setEditModel(group.model)}
            onDelete={() => group.model && setDeleteModel(group.model)}
            onEditPage={setEditPage}
            onDeletePage={setDeletePage}
          />
        ))}

        <Disclosure summary="Подробнее">
          <p>Порядок моделей задаёт порядок в фильтре страницы и в списках консоли.</p>
          <p>В колонке «Кто работает» показаны чаттеры с доступом. Настроить доступ можно в разделе «Люди».</p>
          <p>Отключённая страница сохраняет собранную историю.</p>
        </Disclosure>
      </div>

      {adding && (
        <AddPageWindow
          ofapi={ofapiQuery.status}
          onClose={() => setAdding(null)}
          onChooseOnlyFans={() => {
            setCreate(adding);
            setAdding(null);
          }}
        />
      )}
      {create && ofapiQuery.status === "on" && (
        <CreatePageModal models={modelList} initialModelSlug={create.modelSlug} onClose={() => setCreate(null)} />
      )}
      {showCreateModel && <CreateModelModal onClose={() => setShowCreateModel(false)} />}
      {forbidden && (
        <ForbiddenWordsWindow
          modelSlug={forbidden.modelSlug}
          modelName={forbidden.modelName}
          words={forbidden.words}
          onClose={() => setForbiddenOf(null)}
        />
      )}
      {editModel && <EditModelModal model={editModel} onClose={() => setEditModel(null)} />}
      {deleteModel && <DeleteModelConfirm model={deleteModel} onClose={() => setDeleteModel(null)} />}
      {editPage && !modelsUnavailable && modelList.length > 0 && (
        <EditPageModal page={editPage} models={modelList} onClose={() => setEditPage(null)} />
      )}
      {deletePage && (
        <DeletePageConfirm
          page={deletePage}
          workers={workersOf ? workersOf(deletePage.label).map((worker) => worker.username) : null}
          onClose={() => setDeletePage(null)}
        />
      )}
    </>
  );
}
