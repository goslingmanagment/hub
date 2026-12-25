import { ArrowDown, ArrowUp } from "lucide-react";
import type { AssignedPage } from "@agency_hub_core/contracts";
import { Initials } from "@/components/ui/Initials";
import { IconButton, Menu } from "@agency_hub_core/ui";
import type { PageCollection } from "./pageCollection.js";
import { PageRow, type PageWorker } from "./PageRow.js";
import { pagesCount, type ModelGroup } from "./pagesView.js";

/** A model and its pages: its order, its menu, a row per page. */
export function ModelCard({
  group,
  canMove,
  total,
  first,
  last,
  reorderPending,
  modelsUnavailable,
  highlighted,
  collectionOf,
  workersOf,
  onMove,
  onAddPage,
  forbiddenWords,
  onForbiddenWords,
  onRename,
  onDelete,
  onEditPage,
  onDeletePage,
}: {
  group: ModelGroup;
  total: number;
  canMove: boolean;
  first: boolean;
  last: boolean;
  reorderPending: boolean;
  modelsUnavailable: boolean;
  highlighted: string | null;
  collectionOf: (page: AssignedPage) => PageCollection;
  workersOf: ((label: string) => PageWorker[]) | null;
  onMove: (direction: -1 | 1) => void;
  onAddPage: () => void;
  /** The model's forbidden words: their count (null: not loaded) and the window. */
  forbiddenWords: number | null;
  onForbiddenWords: () => void;
  onRename: () => void;
  onDelete: () => void;
  onEditPage: (page: AssignedPage) => void;
  onDeletePage: (page: AssignedPage) => void;
}) {
  const { model } = group;
  return (
    <section className="ui-card hub-model" aria-label={`Модель ${group.name}`}>
      <div className="ui-card__head settings-model-head">
        <div className="hub-person">
          <Initials name={group.name} />
          <div>
            <h2 className="ui-card__title">{group.name}</h2>
            <p className="hub-meta">
              {total === group.pages.length ? pagesCount(total) : `Показано ${group.pages.length} из ${total}`}
              {model && forbiddenWords !== null && (
                <>
                  {" · "}
                  <button type="button" className="settings-link cursor-pointer" onClick={onForbiddenWords}>
                    {forbiddenWords === 0 ? "стоп-слова не заданы" : `стоп-слов: ${forbiddenWords}`}
                  </button>
                </>
              )}
            </p>
          </div>
        </div>
        {model && (
          <div className="settings-actions">
            {canMove && (
              <>
                <IconButton
                  icon={ArrowUp}
                  label={`Поднять модель ${group.name}`}
                  title="Поднять"
                  disabled={first || reorderPending}
                  onClick={() => onMove(-1)}
                />
                <IconButton
                  icon={ArrowDown}
                  label={`Опустить модель ${group.name}`}
                  title="Опустить"
                  disabled={last || reorderPending}
                  onClick={() => onMove(1)}
                />
              </>
            )}
            <Menu
              label={`Действия с моделью ${group.name}`}
              items={[
                { label: "Добавить страницу", onSelect: onAddPage, disabled: modelsUnavailable },
                { label: "Стоп-слова", onSelect: onForbiddenWords },
                { label: "Переименовать", onSelect: onRename },
                {
                  label: "Удалить модель",
                  danger: true,
                  disabled: model.pageCount > 0,
                  note: model.pageCount > 0 ? "Сначала отключите страницы модели" : undefined,
                  onSelect: onDelete,
                },
              ]}
            />
          </div>
        )}
      </div>
      {group.pages.length > 0 && (
        <div className="ui-table-wrap">
          <table className="ui-table settings-pages-table">
            <colgroup>
              <col className="settings-col-page" />
              <col className="settings-col-status" />
              <col />
              <col className="settings-col-actions" />
            </colgroup>
            <thead>
              <tr>
                <th>Страница</th>
                <th>Сбор данных</th>
                <th>Кто работает</th>
                <th><span className="sr-only">Действия</span></th>
              </tr>
            </thead>
            <tbody>
              {group.pages.map((page) => (
                <PageRow
                  key={page.id}
                  page={page}
                  collection={collectionOf(page)}
                  workers={workersOf?.(page.label) ?? []}
                  editDisabled={modelsUnavailable}
                  highlighted={highlighted === page.label}
                  onEdit={() => onEditPage(page)}
                  onDelete={() => onDeletePage(page)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
