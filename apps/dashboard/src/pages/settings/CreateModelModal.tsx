import { useState } from "react";
import type { CreateModelBody } from "@agency_hub_core/contracts";
import { useAdminCreateModel } from "@/api/adminPages";
import { toast } from "sonner";
import { Button, Field, Modal, TextInput } from "@agency_hub_core/ui";
import { isConflict, toastWriteError } from "@agency_hub_core/ui/settingsFeedback";

const CYRILLIC: Readonly<Record<string, string>> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l",
  м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh",
  щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

/** A short name proposed from the model's name: Latin, lower case, words
 *  joined by a dash ("Мия Вип" → "mia-vip"). The owner may type another. */
function slugFromName(name: string): string {
  return [...name.trim().toLowerCase()]
    .map((char) => CYRILLIC[char] ?? char)
    .join("")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

export function CreateModelModal({ onClose }: { onClose: () => void }) {
  const createModel = useAdminCreateModel();
  const [name, setName] = useState("");
  // null: the short name follows the name until the owner types one himself.
  const [typedSlug, setTypedSlug] = useState<string | null>(null);
  const slug = typedSlug ?? slugFromName(name);
  // A 409: the short name is taken. Shown under its field until it changes.
  const [conflict, setConflict] = useState(false);

  async function handleSubmit() {
    const body: CreateModelBody = {
      slug: slug.trim(),
      name: name.trim(),
    };

    try {
      await createModel.mutateAsync(body);
      toast.success("Модель добавлена");
      onClose();
    } catch (error) {
      if (isConflict(error)) setConflict(true);
      else toastWriteError(error, "Не удалось добавить модель");
    }
  }

  return (
    <Modal
      title="Новая модель"
      onClose={onClose}
      actions={(
        <>
          <Button disabled={createModel.isPending} onClick={onClose}>Отмена</Button>
          <Button variant="primary" loading={createModel.isPending} disabled={!slug.trim() || !name.trim()} onClick={() => void handleSubmit()}>
            {createModel.isPending ? "Добавляем…" : "Добавить модель"}
          </Button>
        </>
      )}
    >
      <Field label="Имя модели">
        {(control) => (
          <TextInput
            {...control}
            value={name}
            onChange={(event) => { setName(event.target.value); setConflict(false); }}
            placeholder="например, Мия"
            autoComplete="off"
          />
        )}
      </Field>
      <Field
        label="Короткое имя"
        hint="Внутреннее имя модели в Hub. Подставляется из имени, менять не обязательно."
        error={conflict && "Модель с таким коротким именем уже есть."}
      >
        {(control) => (
          <TextInput
            {...control}
            value={slug}
            onChange={(event) => { setTypedSlug(event.target.value); setConflict(false); }}
            placeholder="mia"
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </Field>
    </Modal>
  );
}
