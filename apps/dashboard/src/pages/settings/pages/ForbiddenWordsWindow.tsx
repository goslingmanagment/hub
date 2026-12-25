import { useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { toast } from "sonner";
import type { ModelForbiddenWord } from "@agency_hub_core/contracts";
import { useAdminAddForbiddenWord, useAdminRemoveForbiddenWord } from "@/api/forbiddenWords";
import { ModalShell } from "@/components/shared/ModalShell";
import { isConflict, toastWriteError } from "@agency_hub_core/ui/console/settingsFeedback";

/** How a word reads in the list: a hashtag prefix shows what it catches. */
export function forbiddenWordLabel(word: Pick<ModelForbiddenWord, "term" | "matchKind">): string {
  return word.matchKind === "hashtag_prefix" ? `${word.term}, #${word.term}…` : word.term;
}

function WordChips({ words, tone, modelSlug }: { words: ModelForbiddenWord[]; tone: "danger" | "warning"; modelSlug: string }) {
  const remove = useAdminRemoveForbiddenWord(modelSlug);
  if (words.length === 0) return <p className="text-text-muted">Нет</p>;
  return (
    <div className="forbidden-chips" role="list">
      {words.map((word) => (
        <span key={word.id} role="listitem" className={`badge badge-${tone} forbidden-chip`} title={word.note ?? undefined}>
          {forbiddenWordLabel(word)}
          <button
            type="button"
            className="forbidden-chip-remove"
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
        </span>
      ))}
    </div>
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
  const blocking = words.filter((word) => word.severity === "blocking");
  const warning = words.filter((word) => word.severity === "warning");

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
    <ModalShell title={`Стоп-слова: ${modelName}`} onClose={() => { if (!add.isPending) onClose(); }} size="short">
      <div className="space-y-4">
        <p className="text-text-secondary">
          Hub проверяет по ним текст новых постов страниц модели. Старые посты не трогает.
        </p>
        {words.length === 0 && <p className="forbidden-empty">Стоп-слова не заданы: посты модели не проверяются.</p>}
        <section aria-label="Запрет" className="space-y-2">
          <h3 className="field-label">Запрет — пост не утвердить и не отправить</h3>
          <WordChips words={blocking} tone="danger" modelSlug={modelSlug} />
        </section>
        <section aria-label="Предупреждение" className="space-y-2">
          <h3 className="field-label">Предупреждение — видно в черновике, пост уходит</h3>
          <WordChips words={warning} tone="warning" modelSlug={modelSlug} />
        </section>
        <form className="forbidden-add" onSubmit={(event) => void submit(event)}>
          <input
            className="input"
            value={term}
            placeholder="слово или фраза"
            aria-label="Новое стоп-слово"
            aria-invalid={duplicate}
            maxLength={66}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => { setTerm(event.target.value); setDuplicate(false); }}
          />
          <select className="select" aria-label="Что делать" value={severity} onChange={(event) => setSeverity(event.target.value as "blocking" | "warning")}>
            <option value="blocking">Запрет</option>
            <option value="warning">Предупреждение</option>
          </select>
          <button type="submit" className="btn btn-primary" disabled={add.isPending || term.trim() === ""}>Добавить</button>
          <label className="forbidden-prefix">
            <input type="checkbox" checked={prefix} onChange={(event) => setPrefix(event.target.checked)} />
            и все хэштеги, которые с него начинаются
          </label>
          {duplicate && <p className="field-error" role="alert">Это слово уже в списке.</p>}
        </form>
      </div>
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onClose}>Готово</button>
      </div>
    </ModalShell>
  );
}
