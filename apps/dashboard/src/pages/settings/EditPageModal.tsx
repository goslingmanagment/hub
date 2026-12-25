import { useState } from "react";
import { Link } from "react-router";
import type { AssignedPage, ModelListItem } from "@agency_hub_core/contracts";
import { useAdminConfig } from "@/api/adminConfig";
import { useAdminUpdatePage } from "@/api/adminPages";
import { Button, Field, Modal, Select, TextInput } from "@agency_hub_core/ui";
import { toast } from "sonner";
import { platformWord } from "@agency_hub_core/look/words";
import { isConflict, toastWriteError } from "@agency_hub_core/ui/settingsFeedback";
import { pageLabelUses, PAGE_LABEL_KEYS } from "./pages/pageLabelUses.js";

/**
 * «Изменить страницу»: the name and the model; the platform is fixed. The body
 * holds only what changed, nothing changed sends nothing. A new name takes a
 * second step that names the parameters still holding the old one: Hub does not
 * rewrite them, and the extension on the page would quietly lose its functions.
 * The target is the row's page (the path's `pageLabel`).
 */
export function EditPageModal({ page, models, onClose }: { page: AssignedPage; models: ModelListItem[]; onClose: () => void }) {
  const updatePage = useAdminUpdatePage(page.label);
  const config = useAdminConfig();
  const [label, setLabel] = useState(page.label);
  const [modelSlug, setModelSlug] = useState(page.modelSlug);
  const [step, setStep] = useState<"form" | "rename">("form");
  const [conflict, setConflict] = useState(false);

  const newLabel = label.trim();
  const renamed = newLabel !== page.label;
  const moved = modelSlug !== page.modelSlug;

  async function save() {
    if (!renamed && !moved) {
      onClose();
      return;
    }
    try {
      await updatePage.mutateAsync({ ...(renamed && { label: newLabel }), ...(moved && { modelSlug }) });
      toast.success("Страница сохранена");
      onClose();
    } catch (error) {
      if (isConflict(error)) {
        setConflict(true);
        setStep("form");
      } else {
        toastWriteError(error, "Не удалось сохранить страницу");
      }
    }
  }

  const close = () => { if (!updatePage.isPending) onClose(); };
  const movedFact = moved && (
    <>
      <dt>Модель</dt>
      <dd>{page.modelName} → {models.find((model) => model.slug === modelSlug)?.name ?? modelSlug}</dd>
    </>
  );

  if (step === "rename") {
    const uses = config.data ? pageLabelUses(config.data, page.label) : null;
    return (
      // A key of its own: a new window, so the focus moves to «Назад» and a second Enter does not rename.
      <Modal
        key="rename"
        title={`Переименовать ${page.label} в ${newLabel}?`}
        onClose={close}
        size="confirm"
        actions={(
          <>
            <Button disabled={updatePage.isPending} onClick={() => setStep("form")} data-autofocus>Назад</Button>
            <Button variant="primary" loading={updatePage.isPending} onClick={() => void save()}>
              {updatePage.isPending ? "Сохраняем…" : "Переименовать"}
            </Button>
          </>
        )}
      >
        <p className="ui-modal__text">Старое имя перестанет работать в ссылках и закладках. Hub не поправит параметры, где оно записано.</p>
        <dl className="ui-confirm-facts">
          <dt>Где записано</dt>
          <dd>
            {uses === null ? (
              `Не удалось проверить параметры. Имя могут хранить: ${PAGE_LABEL_KEYS.slice(0, 4).map((entry) => entry.name).join(", ")}`
            ) : uses.length === 0 ? (
              "Нигде: параметры его не называют"
            ) : (
              <ul className="space-y-1">
                {uses.map((use) => (
                  <li key={use.key}><Link to={use.to} className="ui-link" target="_blank" rel="noopener">{use.name}</Link></li>
                ))}
              </ul>
            )}
          </dd>
          {(uses === null || uses.length > 0) && (
            <>
              <dt>Что будет</dt>
              <dd>Пока вы не поправите эти параметры, функции на новом имени не работают. В расширении страница останется без функций.</dd>
            </>
          )}
          {movedFact}
          <dt>Отменить</dt>
          <dd>Можно: переименуйте обратно</dd>
        </dl>
      </Modal>
    );
  }

  return (
    <Modal
      title={`Изменить страницу ${page.label}`}
      onClose={close}
      actions={(
        <>
          <Button disabled={updatePage.isPending} onClick={onClose}>Отмена</Button>
          <Button
            variant="primary"
            loading={updatePage.isPending}
            disabled={!newLabel}
            onClick={() => (renamed ? setStep("rename") : void save())}
          >
            {updatePage.isPending ? "Сохраняем…" : "Сохранить"}
          </Button>
        </>
      )}
    >
      <p className="text-14 text-ink-2">{platformWord(page.platform)}. Площадку страницы изменить нельзя.</p>
      <Field label="Название страницы" error={conflict && "Страница с таким названием уже есть."}>
        {(control) => (
          <TextInput
            {...control}
            value={label}
            onChange={(event) => { setLabel(event.target.value); setConflict(false); }}
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </Field>
      <Field label="Модель">
        {(control) => (
          <Select {...control} value={modelSlug} onChange={(event) => setModelSlug(event.target.value)}>
            {models.map((model) => <option key={model.slug} value={model.slug}>{model.name}</option>)}
          </Select>
        )}
      </Field>
      {(renamed || moved) && newLabel && (
        <dl className="ui-confirm-facts">
          {renamed && (
            <>
              <dt>Было → стало</dt>
              <dd>{page.label} → {newLabel}</dd>
            </>
          )}
          {movedFact}
        </dl>
      )}
    </Modal>
  );
}
