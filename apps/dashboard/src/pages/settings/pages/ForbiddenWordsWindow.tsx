import { useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { toast } from "sonner";
import type { ModelForbiddenWord } from "@agency_hub_core/contracts";
import { useAdminAddForbiddenWord, useAdminRemoveForbiddenWord } from "@/api/forbiddenWords";
import { Badge, Button, Checkbox, Modal, Select, TextInput } from "@agency_hub_core/ui";
import { isConflict, toastWriteError } from "@agency_hub_core/ui/settingsFeedback";

function WordChips({ words, tone, modelSlug }: { words: ModelForbiddenWord[]; tone: "danger" | "warning"; modelSlug: string }) {
  const remove = useAdminRemoveForbiddenWord(modelSlug);
  if (words.length === 0) return <p className="text-ink-3">Нет</p>;
  return (
    <ul className="flex flex-wrap gap-2">
      {words.map((word) => (
        <li key={word.id}>
          <Badge tone={tone} className="pr-1" title={word.note ?? undefined}>
            {word.matchKind === "hashtag_prefix" ? `${word.term}, #${word.term}…` : word.term}
            <button
              type="button"
              className="forbidden-remove"
              aria-label={`Убрать «${word.term}»`}
              disabled={remove.isPending}
              onClick={() => {
                remove.mutate(word.id, {
                  onSuccess: () => toast.success(`«${word.term}» убрано`),
                  onError: (error) => toastWriteError(error, "Не удалось убрать слово"),
                });
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </Badge>
        </li>
      ))}
    </ul>
  );
}

/**
 * «Стоп-слова» of one model (0461): the words a new post of the model's pages must not carry. «Запрет» stops the
 * post's approval and its send; «Предупреждение» is shown on the draft and lets it through. Old posts are not checked.
 */
export function ForbiddenWordsWindow({ modelSlug, modelName, words, onClose }: {
  modelSlug: string;
  modelName: string;
  words: ModelForbiddenWord[];
  onClose: () => void;
}) {
  const add = useAdminAddForbiddenWord(modelSlug);
  const [term, setTerm] = useState("");
  const [severity, setSeverity] = useState<"blocking" | "warning">("blocking");
  const [prefix, setPrefix] = useState(false);
  const [duplicate, setDuplicate] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const text = term.trim();
    if (text === "") return;
    try {
      await add.mutateAsync({ term: text, severity, ...(prefix ? { matchKind: "hashtag_prefix" as const } : {}) });
      setTerm("");
      setPrefix(false);
    } catch (error) {
      if (isConflict(error)) setDuplicate(true);
      else toastWriteError(error, "Не удалось добавить слово");
    }
  }

  return (
    <Modal
      title={`Стоп-слова: ${modelName}`}
      onClose={() => { if (!add.isPending) onClose(); }}
      actions={<Button onClick={onClose}>Готово</Button>}
    >
      <p className="text-ink-2">Hub проверяет по ним текст новых постов страниц модели. Старые посты не трогает.</p>
      {words.length === 0 && <p className="text-warn-text">Стоп-слова не заданы: посты модели не проверяются.</p>}
      <section aria-label="Запрет" className="space-y-2">
        <h3 className="ui-field__label">Запрет — пост не утвердить и не отправить</h3>
        <WordChips words={words.filter((word) => word.severity === "blocking")} tone="danger" modelSlug={modelSlug} />
      </section>
      <section aria-label="Предупреждение" className="space-y-2">
        <h3 className="ui-field__label">Предупреждение — видно в черновике, пост уходит</h3>
        <WordChips words={words.filter((word) => word.severity === "warning")} tone="warning" modelSlug={modelSlug} />
      </section>
      <form className="forbidden-add" onSubmit={(event) => void submit(event)}>
        <TextInput
          value={term}
          placeholder="слово или фраза"
          aria-label="Новое стоп-слово"
          aria-invalid={duplicate}
          maxLength={66}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => { setTerm(event.target.value); setDuplicate(false); }}
        />
        <Select aria-label="Что делать" value={severity} onChange={(event) => setSeverity(event.target.value as "blocking" | "warning")}>
          <option value="blocking">Запрет</option>
          <option value="warning">Предупреждение</option>
        </Select>
        <Button variant="primary" type="submit" loading={add.isPending} disabled={term.trim() === ""}>Добавить</Button>
        <Checkbox className="col-span-full" checked={prefix} onChange={setPrefix} label="и все хэштеги, которые с него начинаются" />
        {duplicate && <p className="ui-field__error" role="alert">Это слово уже в списке.</p>}
      </form>
    </Modal>
  );
}
