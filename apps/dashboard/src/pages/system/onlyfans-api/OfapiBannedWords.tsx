import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { kernel } from "@/api/sdk";
import { formatDateTime } from "@agency_hub_core/look/format";
import { Button, Confirm, Field, TextInput } from "@agency_hub_core/ui";
import { ruPlural } from "@agency_hub_core/look/plural";

/**
 * The OnlyFans API's banned-words dictionary: a bounded, explicit download. The
 * request is the old one (`ofapiBannedWordsRefresh {maxPages}`); it now asks first,
 * because it spends credits, and waits while the API is off.
 */
export function OfapiBannedWords({ blocked }: { blocked: string | null }) {
  const [maxPages, setMaxPages] = useState(1);
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const query = useQuery({ queryKey: ["ofapi", "banned-words"], queryFn: () => kernel.ofapiBannedWordsAdminGet(), meta: { suppressGlobalError: true } });
  const refresh = useMutation({ meta: { suppressGlobalError: true }, mutationFn: () => kernel.ofapiBannedWordsRefresh({ body: { maxPages } }), onSuccess: () => qc.invalidateQueries({ queryKey: ["ofapi", "banned-words"] }) });
  const requests = `${maxPages} ${ruPlural(maxPages, "запроса", "запросов", "запросов")} по 100 строк`;
  return (
    <div className="sys-stack-16">
      <p className="font-medium">
        {query.data
          ? `${query.data.entries.length} выражений · ${query.data.complete ? "полный обход" : "частичный обход"} · загружен ${formatDateTime(query.data.observedAt, { yearUnlessCurrent: true })}`
          : query.isLoading ? "Читаем сохранённый словарь…" : query.isError ? "Сохранённый словарь недоступен" : "Словарь ещё не загружен"}
      </p>
      <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
        <Field label="Не более страниц">
          {(control) => (
            <TextInput
              {...control}
              className="sys-cap-input"
              aria-label="Лимит страниц словаря"
              type="number"
              min={1}
              max={30}
              value={maxPages}
              onChange={(e) => setMaxPages(Math.max(1, Math.min(30, Number(e.target.value) || 1)))}
            />
          )}
        </Field>
        <Button
          disabled={refresh.isPending || blocked !== null}
          title={blocked ?? undefined}
          onClick={() => setConfirming(true)}
        >
          {refresh.isPending ? "Загружаем…" : "Загрузить ограниченный словарь"}
        </Button>
      </div>
      <p className="ui-field__hint">До {requests}. Цена не подтверждена; фактические кредиты записываются в журнал. Фонового обновления нет.</p>
      {refresh.isError && <p role="alert" className="sys-error">Не удалось загрузить словарь.</p>}
      {confirming && (
        <Confirm
          title="Загрузить словарь запрещённых слов?"
          message="Hub запросит словарь у OnlyFans API."
          facts={[
            { label: "Что именно", value: `до ${requests}` },
            { label: "Сколько стоит", value: "цена не подтверждена, фактические кредиты попадут в журнал" },
            { label: "Отменить", value: "нельзя, запросы уйдут сразу" },
          ]}
          confirmLabel="Загрузить словарь"
          pendingLabel="Загружаем…"
          tone="primary"
          isPending={refresh.isPending}
          onConfirm={() => refresh.mutate(undefined, { onSettled: () => setConfirming(false) })}
          onClose={() => setConfirming(false)}
        />
      )}
    </div>
  );
}
