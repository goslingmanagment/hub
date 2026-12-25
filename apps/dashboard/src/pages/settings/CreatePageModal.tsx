import { useState } from "react";
import type { ModelListItem } from "@agency_hub_core/contracts";
import { toast } from "sonner";
import { useAdminCreatePage, useAdminVerifyCredentials } from "@/api/adminPages";
import { Button, Field, Modal, Notice, Select, TextInput } from "@agency_hub_core/ui";
import { isConflict, rawError, toastWriteError } from "@agency_hub_core/ui/settingsFeedback";

/** A new OnlyFans page: its account found in OnlyFans API by its username. A
 *  Fansly page is connected through its own server browser instead
 *  (`/settings/pages/connect`). Opened only while the API is on. */
export function CreatePageModal({ models, onClose, initialModelSlug }: {
  models: ModelListItem[];
  onClose: () => void;
  initialModelSlug?: string | undefined;
}) {
  const createPage = useAdminCreatePage();
  // Its answer is about the name typed now: another name resets it.
  const verify = useAdminVerifyCredentials();
  const [modelSlug, setModelSlug] = useState(initialModelSlug ?? models[0]?.slug ?? "");
  const [label, setLabel] = useState("");
  const [username, setUsername] = useState("");

  async function handleCreate() {
    try {
      const result = await createPage.mutateAsync({
        platform: "onlyfans",
        username: username.trim(),
        modelSlug,
        label: label.trim(),
      });
      if (result.syncQueued) {
        toast.success("Страница добавлена: первый сбор данных уже в очереди");
      } else {
        toast.warning(result.syncWarning?.message ?? "Страница добавлена, но первый сбор данных не запустился");
      }
      onClose();
    } catch (error) {
      toastWriteError(error, isConflict(error) ? "Страница с таким названием уже есть." : "Не удалось добавить страницу");
    }
  }

  return (
    <Modal
      title="Добавить страницу OnlyFans"
      onClose={onClose}
      actions={(
        <>
          {!verify.data && <span className="mr-auto self-center text-14 text-ink-2">Создать можно после проверки аккаунта.</span>}
          <Button onClick={onClose}>Отмена</Button>
          <Button
            variant="primary"
            loading={createPage.isPending}
            disabled={!verify.data || !label.trim() || !modelSlug}
            onClick={() => void handleCreate()}
          >
            {createPage.isPending ? "Создаём…" : "Создать страницу"}
          </Button>
        </>
      )}
    >
      <Field label="Модель">
        {(control) => (
          <Select {...control} value={modelSlug} onChange={(event) => setModelSlug(event.target.value)}>
            <option value="">Выберите модель…</option>
            {models.map((model) => <option key={model.slug} value={model.slug}>{model.name}</option>)}
          </Select>
        )}
      </Field>
      <Field label="Название страницы" hint="Так страница будет называться в Hub и у чаттеров.">
        {(control) => (
          <TextInput
            {...control}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="например, mia-of"
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </Field>
      <section className="space-y-4 border-t border-line-soft pt-4" aria-label="Аккаунт">
        <h3 className="ui-card__title">Аккаунт</h3>
        <Field
          label="Имя пользователя на OnlyFans"
          hint="Сначала подключите этот аккаунт в OnlyFans API: Hub читает страницу через него, прокси и пароль здесь не нужны."
        >
          {(control) => (
            <TextInput
              {...control}
              value={username}
              onChange={(event) => { setUsername(event.target.value); verify.reset(); }}
              placeholder="например, devlora"
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button
            loading={verify.isPending}
            disabled={!username.trim() || verify.isSuccess}
            onClick={() => verify.mutate({ platform: "onlyfans", username: username.trim() })}
          >
            {verify.isPending ? "Проверяем…" : "Проверить аккаунт"}
          </Button>
          {(verify.isIdle || verify.isPending) && <span className="text-14 text-ink-2">Hub найдёт этот аккаунт в OnlyFans API.</span>}
        </div>
        {verify.data && (
          <Notice tone="success" role="status">
            Аккаунт найден: @{verify.data.username ?? "неизвестно"}
            {verify.data.displayName && ` (${verify.data.displayName})`}
          </Notice>
        )}
        {verify.isError && (
          <Notice tone="danger" role="alert"><span title={rawError(verify.error)}>Проверка не удалась</span></Notice>
        )}
      </section>
    </Modal>
  );
}
