import { useState } from "react";
import { Button, Card, Field, Modal, Notice, TextInput, toast } from "@agency_hub_core/ui";
import { refusal } from "@agency_hub_core/ui/people/registry";
import { useUpdatePerson } from "./registry";

export function SaleTelegramCard({ code, primaryId, current }: { code: string; primaryId: number; current: number | null }) {
  const update = useUpdatePerson(code);
  const [draft, setDraft] = useState("");
  const [confirm, setConfirm] = useState<number | null | undefined>();
  const [problem, setProblem] = useState<string | null>(null);
  const next = Number(draft);
  const error = !/^[1-9]\d*$/.test(draft) || !Number.isSafeInteger(next) ? "Введите числовой ID без @."
    : next === primaryId ? "Это основной ID." : next === current ? "Этот ID уже привязан." : undefined;

  function save() {
    if (confirm === undefined || update.isPending) return;
    update.mutate({ saleTelegram: { primaryId, expectedId: current, userId: confirm, confirmed: true } }, {
      onSuccess: () => {
        setConfirm(undefined);
        toast.success(confirm === null ? "Второй Telegram отвязан" : "Второй Telegram привязан");
      },
      onError: (failure) => {
        const { reason } = refusal(failure);
        setConfirm(undefined);
        setProblem(reason === "telegram_taken" ? "Этот ID уже указан в другой карточке."
          : reason === "telegram_stale" ? "Привязка изменилась. Обновите карточку."
          : "Не удалось изменить привязку. Обновите карточку и попробуйте ещё раз.");
      },
    });
  }

  return (
    <Card title="Второй Telegram для решений по продажам"
      description="Только для ваших решений о том, кому засчитать продажу. Вход в Hub и уведомления не изменятся.">
      <div className="access-invite">
        <p className="access-text">Основной ID: {primaryId} · Второй ID: {current ?? "не привязан"}</p>
        <Field label="ID второго аккаунта" error={draft ? error : undefined}>
          {(control) => <TextInput {...control} inputMode="numeric" autoComplete="off" value={draft}
            onChange={(event) => { setDraft(event.target.value.trim()); setProblem(null); }} />}
        </Field>
        {problem && <Notice tone="danger" role="alert">{problem}</Notice>}
        <div>
          <Button disabled={!!error} onClick={() => setConfirm(next)}>{current === null ? "Привязать" : "Заменить"}</Button>
          {current !== null && <Button variant="ghost" onClick={() => setConfirm(null)}>Отвязать</Button>}
        </div>
      </div>
      {confirm !== undefined && (
        <Modal title={confirm === null ? "Отвязать второй Telegram?" : "Подтвердите свой второй Telegram"}
          onClose={() => { if (!update.isPending) setConfirm(undefined); }} explicitCloseOnly={update.isPending}
          actions={<>
            <Button disabled={update.isPending} onClick={() => setConfirm(undefined)}>Отмена</Button>
            <Button variant="primary" loading={update.isPending} onClick={save}>Подтвердить</Button>
          </>}>
          <div className="access-invite">
            {confirm !== null && <p>Проверьте, что ID <strong>{confirm}</strong> принадлежит вам. Hub будет принимать решения по продажам с этого аккаунта от вашего имени.</p>}
            {current !== null && <p>Решения с ID <strong>{current}</strong> больше не будут приниматься.</p>}
            <p>Основной ID {primaryId} останется активным.</p>
          </div>
        </Modal>
      )}
    </Card>
  );
}
