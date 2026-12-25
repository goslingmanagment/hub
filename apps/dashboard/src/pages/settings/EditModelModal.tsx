import { useState } from "react";
import type { ModelListItem, UpdateModelBody } from "@agency_hub_core/contracts";
import { useAdminUpdateModel } from "@/api/adminPages";
import { Button, Disclosure, Field, Modal, TextInput } from "@agency_hub_core/ui";
import { toast } from "sonner";
import { isConflict, toastWriteError } from "@agency_hub_core/ui/settingsFeedback";

/**
 * «Переименовать модель»: the name in front, the short name folded under
 * «Подробнее», away from the harmless field. The body holds only what changed;
 * nothing changed, nothing is sent. The target is the row's model.
 */
export function EditModelModal({ model, onClose }: { model: ModelListItem; onClose: () => void }) {
  const updateModel = useAdminUpdateModel(model.slug);
  const [slug, setSlug] = useState(model.slug);
  const [name, setName] = useState(model.name);
  const [conflict, setConflict] = useState(false);

  async function handleSubmit() {
    const body: UpdateModelBody = {};
    if (slug.trim() !== model.slug) body.slug = slug.trim();
    if (name.trim() !== model.name) body.name = name.trim();

    if (!body.slug && !body.name) {
      onClose();
      return;
    }

    try {
      await updateModel.mutateAsync(body);
      toast.success("Модель сохранена");
      onClose();
    } catch (error) {
      if (isConflict(error)) setConflict(true);
      else toastWriteError(error, "Не удалось сохранить модель");
    }
  }

  return (
    <Modal
      title={`Переименовать модель «${model.name}»`}
      onClose={() => { if (!updateModel.isPending) onClose(); }}
      actions={(
        <>
          <Button disabled={updateModel.isPending} onClick={onClose}>Отмена</Button>
          <Button variant="primary" loading={updateModel.isPending} disabled={!slug.trim() || !name.trim()} onClick={() => void handleSubmit()}>
            {updateModel.isPending ? "Сохраняем…" : "Сохранить"}
          </Button>
        </>
      )}
    >
      <Field label="Имя модели">
        {(control) => <TextInput {...control} value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" />}
      </Field>
      <Disclosure summary="Подробнее" open={conflict || slug !== model.slug ? true : undefined}>
        <Field
          label="Короткое имя"
          hint="Внутреннее имя модели в Hub. Обычно его не меняют."
          error={conflict && "Модель с таким коротким именем уже есть."}
        >
          {(control) => (
            <TextInput
              {...control}
              value={slug}
              onChange={(event) => { setSlug(event.target.value); setConflict(false); }}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
      </Disclosure>
    </Modal>
  );
}
