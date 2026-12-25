import { useState } from "react";
import type { AdminAiChatterLimit } from "@agency_hub_core/contracts";
import { microUsdFromDollars } from "@agency_hub_core/shared";
import { toast } from "sonner";
import { useAdminUpdateAiChatterLimit } from "@/api/adminAiSpend";
import { Button, Field, Modal, Notice, TextInput } from "@agency_hub_core/ui";
import { formatAiUsd, formatBusinessDateShort } from "@agency_hub_core/look/format";
import { isUnknownOutcome } from "@agency_hub_core/ui/settingsFeedback";

/** A comma is a point, `$` and spaces go, 0 to 1000. */
function parseLimitDollars(text: string): number | null {
  const parsed = Number(text.replace(",", ".").replace(/[$\s]/g, ""));
  return text.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 && parsed <= 1000 ? parsed : null;
}

const LIMIT_MAX = microUsdFromDollars(1000);

/**
 * A person's daily AI limit: what it was and what it becomes, before the one
 * request. The person is the row's; a past day says the change is for now.
 */
export function LimitWindow({ person, day, live, onClose }: {
  person: AdminAiChatterLimit;
  /** The day the screen shows; a past one gets its notice. */
  day: string;
  live: boolean;
  onClose: () => void;
}) {
  const update = useAdminUpdateAiChatterLimit();
  const current = person.dailyLimitMicroUsd;
  const written = current === null ? "" : (current / 1_000_000).toFixed(2);
  const [draft, setDraft] = useState(written);
  const [removing, setRemoving] = useState(false);
  const parsed = parseLimitDollars(draft);
  const next = parsed === null ? null : microUsdFromDollars(parsed);

  function save(dailyLimitMicroUsd: number | null) {
    update.mutate({ userId: person.userId, body: { dailyLimitMicroUsd } }, {
      onSuccess: () => {
        toast.success(dailyLimitMicroUsd === null ? `Лимит ${person.username} убран` : `Лимит ${person.username}: ${formatAiUsd(dailyLimitMicroUsd)}`);
        onClose();
      },
    });
  }

  return (
    <Modal
      title={`Лимит ИИ в день: ${person.username}`}
      onClose={() => { if (!update.isPending) onClose(); }}
      explicitCloseOnly={draft !== written || update.isPending}
      size="confirm"
      actions={(
        <>
          {current !== null && !removing && (
            <Button
              variant="ghost"
              className="mr-auto text-bad-text"
              disabled={update.isPending}
              onClick={() => { update.reset(); setRemoving(true); }}
            >
              Убрать лимит
            </Button>
          )}
          <Button disabled={update.isPending} onClick={() => (removing ? setRemoving(false) : onClose())}>{removing ? "Назад" : "Отмена"}</Button>
          <Button
            variant="primary"
            loading={update.isPending}
            disabled={!removing && (next === null || next === current)}
            onClick={() => save(removing ? null : next)}
          >
            {update.isPending ? "Сохраняем…" : removing ? "Подтвердить: убрать лимит" : "Сохранить лимит"}
          </Button>
        </>
      )}
    >
      {!live && <Notice>Вы смотрите {formatBusinessDateShort(day).replace(/\.$/, "")}. Правка меняет лимит сейчас, а не тот день.</Notice>}
      {removing ? (
        <p className="ui-modal__text">Личного лимита не будет, останется общий потолок на страницу.</p>
      ) : (
        <Field
          label="Лимит, долларов"
          hint={`От $0.00 до ${formatAiUsd(LIMIT_MAX)}. ${live ? "Сегодня" : "В тот день"} потрачено ${formatAiUsd(person.spentMicroUsd)}.`}
          error={draft.trim() !== "" && parsed === null ? "Нужна сумма в долларах, например $5.00." : undefined}
        >
          {(control) => (
            <TextInput
              {...control}
              className="tabular-nums"
              inputMode="decimal"
              value={draft}
              placeholder="например, 5.00"
              autoFocus
              onChange={(event) => setDraft(event.target.value)}
            />
          )}
        </Field>
      )}
      {!removing && next === 0 && (
        <p className="text-14 text-ink-2">При $0.00 человек тратит только общий запас. Когда запас кончится, у него не работает весь ИИ до 00:00.</p>
      )}
      <dl className="ui-confirm-facts">
        <dt>Было → стало</dt>
        <dd className="tabular-nums">
          {current === null ? "нет" : formatAiUsd(current)} → {removing ? "нет" : next === null ? "…" : formatAiUsd(next)}
        </dd>
        <dt>Когда</dt>
        <dd>Сразу. Новый день начнётся в 00:00 по Москве</dd>
      </dl>
      {update.error && (
        <Notice tone="warning" role="alert">
          {isUnknownOutcome(update.error)
            ? "Hub не ответил: неизвестно, сохранилось ли. Закройте окно и посмотрите столбец «Лимит»."
            : "Не удалось сохранить. Лимит прежний."}
        </Notice>
      )}
    </Modal>
  );
}
