import { useEffect, useReducer } from "react";
import { toast } from "sonner";
import type { PageFanDetailResponse } from "@agency_hub_core/contracts";
import { useCreateFanNote } from "@/screens/fans/data";
import { usePeopleIndex } from "@/shared/people";
import { Button, Card, Skeleton, Textarea } from "@agency_hub_core/ui";
import { formatDateTime } from "@agency_hub_core/look/format";
import { isUnknownOutcome, UNKNOWN_OUTCOME } from "@agency_hub_core/ui/settingsFeedback";
import { fanNoteDraftsReducer } from "./fanNoteDrafts.js";

type Note = PageFanDetailResponse["page"]["notes"][number];

/** Who wrote a note: the person of the login, by the registry the team reads (Workboard's one name of a person). */
function useAuthors() {
  const people = usePeopleIndex();
  return { get: (userId: number) => people.personOf(userId)?.displayName ?? null };
}

/**
 * «Заметка для страницы mia-1». The page and the fan come from the path, never
 * from the filter; one press, one request, the draft stays until it succeeds (§8.4).
 */
export function FanNotes({ pageLabel, platformUserId, routeKey, principalId, notes }: {
  pageLabel: string;
  platformUserId: string;
  routeKey: string;
  principalId: number | null;
  /** Null: the fan's card has not come yet. */
  notes: readonly Note[] | null;
}) {
  const [noteDrafts, dispatchNoteDraft] = useReducer(fanNoteDraftsReducer, { principalId, drafts: {} });
  const noteBody = noteDrafts.principalId === principalId ? noteDrafts.drafts[routeKey] ?? "" : "";
  const setNoteBody = (text: string) => dispatchNoteDraft({ type: "edit", principalId, routeKey, text });
  useEffect(() => { dispatchNoteDraft({ type: "principal", principalId }); }, [principalId]);
  const createNote = useCreateFanNote();
  const authors = useAuthors();

  async function handleAddNote() {
    const body = noteBody.trim();
    if (!body || createNote.isPending) return;
    const submittedRoute = routeKey;
    const submittedText = noteBody;
    const submittedPrincipalId = principalId;
    try {
      await createNote.mutateAsync({ pageLabel, platformUserId, body });
      dispatchNoteDraft({ type: "saved", principalId: submittedPrincipalId, routeKey: submittedRoute, submittedText });
      toast.success(`Заметка добавлена на ${pageLabel}`);
    } catch (error) {
      toast.error(isUnknownOutcome(error)
        ? `${UNKNOWN_OUTCOME} Обновите экран и проверьте заметки. Текст остался в поле.`
        : "Не удалось добавить заметку: Hub отказал. Текст остался в поле.");
    }
  }

  return (
    <Card title={`Заметка для страницы ${pageLabel}`}>
      <div className="fan-notes">
        <Textarea
          aria-label="Новая заметка о фане"
          value={noteBody}
          onChange={(event) => setNoteBody(event.target.value)}
          placeholder="Напишите заметку…"
        />
        <Button variant="primary" size="sm" loading={createNote.isPending} disabled={notes === null || !noteBody.trim()} onClick={() => void handleAddNote()}>
          {createNote.isPending ? "Сохраняем…" : "Добавить заметку"}
        </Button>
        {notes === null ? <p className="fan-sub fan-wait"><Skeleton width="60%" /></p> : notes.length === 0 ? (
          <p className="fan-sub">Заметок пока нет.</p>
        ) : (
          <ul className="fan-rows">
            {[...notes].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((note) => {
              const author = note.authorUserId === null ? null : authors.get(note.authorUserId) ?? null;
              return (
                <li key={note.id}>
                  <p className="fan-sub">{formatDateTime(note.createdAt, { yearUnlessCurrent: true })}{author && ` · ${author}`}</p>
                  <p className="fan-note-text">{note.body}</p>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}
