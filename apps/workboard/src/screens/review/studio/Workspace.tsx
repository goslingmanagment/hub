import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Modal } from "@agency_hub_core/ui";
import { fanCardHref } from "@/shared/links";
import { ChatDetails } from "../ChatDetails";
import { Evidence } from "../Evidence";
import type { ReviewModel } from "../data";

type Texts = Record<string, string>;
type Tools = {
  notes: Texts;
  write: (key: string, value: string) => void;
  hideMessages: boolean;
  setHideMessages: (value: boolean) => void;
  toast: (text: string) => void;
  explain: () => void;
  details: (key: string) => void;
  evidence: (key: string, ref: string) => void;
};
const ToolsContext = createContext<Tools | null>(null);
export function useWorkspace() {
  const tools = useContext(ToolsContext);
  if (!tools) throw new Error("Missing review workspace");
  return tools;
}

export function Workspace({ model, children }: { model: ReviewModel; children: ReactNode }) {
  const [notes, setNotes] = useState<Texts>({});
  const [hideMessages, conceal] = useState(false);
  const [help, explain] = useState(false);
  const [message, setMessage] = useState("");
  const timer = useRef<number | undefined>(undefined);
  const [about, describe] = useState<string | null>(null);
  const person = about ? model.index.chats.find((row) => row.key === about) : null;
  const href = person?.fanRef ? fanCardHref(person.pageLabel, person.platform, person.fanRef) : undefined;
  const [proof, setProof] = useState<{ key: string; ref: string } | null>(null);
  const transcript = proof ? model.transcript(proof.key) : null;
  const mine = transcript?.chat.messages.filter((m) => m.mine) ?? [];
  const index = mine.findIndex((m) => m.ref === proof?.ref);
  const entry = mine[index];
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const toast = useCallback((v: string) => {
    window.clearTimeout(timer.current);
    setMessage(v);
    timer.current = window.setTimeout(() => setMessage(""), 3000);
  }, []);
  const setHideMessages = (value: boolean) => {
    if (value) {
      setProof(null);
      describe(null);
    }
    conceal(value);
  };
  return (
    <ToolsContext.Provider
      value={{
        notes,
        write: (key, value) => setNotes((n) => ({ ...n, [key]: value })),
        hideMessages,
        setHideMessages,
        toast,
        explain: () => explain(true),
        details: describe,
        evidence: (key, ref) => setProof({ key, ref }),
      }}
    >
      {children}
      {message && (
        <div role="status" className="studioToast">
          {message}
        </div>
      )}
      {help && (
        <Modal title="Как читать график" onClose={() => explain(false)}>
          <div className="wb-studio">
            <div className="rStack">
              <p>
                Потяните по графику, чтобы увидеть сообщения и ожидания за выбранные минуты. Двигайте отрезок за середину или
                меняйте его границы за края.
              </p>
              <p>
                <b className="peach">Темп</b> · личные сообщения за последние минуты выбранного окна. Массовые рассылки и Hi
                исключены. По умолчанию окно составляет 10 минут.
              </p>
              <p>
                <b className="purple">Медиана</b> · половина ответов быстрее, половина медленнее. Линия показывает последние
                30 минут при пяти и более ответах. Для отрезка берём сами ответы за выбранное время.
              </p>
              <p>
                <b className="mint">Ждут ответа</b> · очередь в середине минуты. В неё не входят фаны, которые ждали с
                прошлой смены и больше не писали.
              </p>
              <p>Стрелки сдвигают выделение. Удерживайте Shift для быстрого перемещения. Escape снимает выделение.</p>
            </div>
          </div>
        </Modal>
      )}
      {!hideMessages && person && (
        <Modal title={person.fanDisplayName || person.fanUsername || "О диалоге"} onClose={() => describe(null)}>
          <div className="studioPerson">
            {person.fanUsername && person.fanDisplayName && <span>@{person.fanUsername.replace(/^@/, "")}</span>}
            <p>
              <ChatDetails row={person} shift={model.index.shift} />
            </p>
            <p>
              Входящих за смену · {person.fan} · Исходящих чаттера · {person.mine}
            </p>
            {href && (
              <a className="ui-link" href={href}>
                Открыть карточку фана
              </a>
            )}
          </div>
        </Modal>
      )}
      {!hideMessages && proof && entry && transcript && (
        <Modal title="Откуда текст" onClose={() => setProof(null)}>
          <div className="studioEvidence">
            <Evidence
              transcript={transcript}
              message={entry}
              shiftStart={model.index.shift.start}
              position={{ index, count: mine.length }}
              onStep={(delta) => {
                const next = mine[index + delta];
                if (next) setProof({ ...proof, ref: next.ref });
              }}
              onClose={() => setProof(null)}
            />
          </div>
        </Modal>
      )}
    </ToolsContext.Provider>
  );
}
