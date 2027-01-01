import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowUpRight, ChevronLeft, ChevronRight, LockKeyhole } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ContactTag } from "@agency_hub_core/shared";
import { Avatar, Modal } from "@agency_hub_core/ui";
import { kernel } from "@/shared/hub";
import { fanCardHref } from "@/shared/links";
import { previewId } from "@/app/document";
import { TeamDate } from "../TeamDate.js";
import { Transcript } from "../Transcript.js";
import { fanIdentity } from "../model.js";
import { Assignment, Editor, useSave, WorkControls } from "./Actions.js";
import { rules, sections, type Person, type Places } from "./model.js";
import { Notes } from "./Notes.js";

const mobile = "(max-width: 860px)";
function onResize(update: () => void) {
  const media = window.matchMedia(mobile);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}
type Props = {
  p: Person; user: number; mask: boolean; focus?: string | undefined; ranks?: Places | undefined;
  count: number; index: number; canBack: boolean; canNext: boolean; step: (move: 1 | -1) => void; close: () => void;
};

function useHistory(p: Person, user: number, canRead: boolean, focus: string | undefined) {
  const { row, board } = p;
  const { pageLabel } = board.page;
  return useInfiniteQuery({
    queryKey: ["contactHistory", user, pageLabel, row.member, row.tail, row.version, row.lastKind, focus, p.basis],
    queryFn: ({ pageParam, signal }) => kernel.fanPulseHistory({
      params: { pageLabel, member: String(row.member) },
      query: { contact: "1", ...(pageParam ? { before: pageParam } : focus ? { focus } : {}) },
    }, { signal }),
    initialPageParam: null as string | null, getNextPageParam: (last) => last.before,
    retry: false, gcTime: 0, enabled: canRead, refetchOnWindowFocus: "always", meta: { suppressGlobalError: true },
  });
}

export function ContactReader({ p, user, mask, index, step, canBack, canNext, count, close, focus, ranks }: Props) {
  const { row, board } = p;
  const identity = fanIdentity(row, mask);
  const canRead = !mask && p.readable;
  const narrow = useSyncExternalStore(onResize, () => window.matchMedia(mobile).matches);
  const [pane, show] = useState<"chat" | "story" | "manage">(canRead && narrow && focus ? "chat" : "story");
  const [anchor, go] = useState(focus);
  const [selection, select] = useState(focus);
  const history = useHistory(p, user, canRead, anchor);
  const messages = useMemo(() => history.data?.pages.slice().reverse().flatMap((page) => page.messages) ?? [], [history.data]);
  const target = useMemo(() => selection ? messages.find((l) => l.ref === selection) : undefined, [selection, messages]);
  const [editor, edit] = useState<{ ref?: string; tag?: ContactTag; basis: string }>();
  const started = useRef(performance.now());
  const save = useSave(p, () => { edit(undefined); show("story"); });
  const writable = canRead && !!row.tail && previewId === null && history.isSuccess && !history.isPaused;
  const jump = (ref: string) => {
    if (!messages.some((l) => l.ref === ref)) go(ref);
    select(ref);
    if (narrow) show("chat");
  };
  const annotate = (ref: string, tag?: ContactTag) => {
    jump(ref);
    edit({ ref, ...(tag && { tag }), basis: p.basis });
    show("manage");
  };
  const back = () => { edit(undefined); show("story"); };
  const failed = history.isError || history.isPaused;
  const chosen = editor?.ref ? messages.find((line) => line.ref === editor.ref) : undefined;
  const [confirm, ask] = useState(false);
  useEffect(() => { ask(false); }, [p.w.boundary?.revision]);
  return <Modal className="fp-chat cr-modal" size="wide" onClose={close} closeLabel="Закрыть диалог" title={<>
    <span className="fp-name">
      <Avatar className="fp-face" name={identity.name} letters={identity.initial} avatarKey={row.avatar} masked={mask} data-swatch={row.member % 6} aria-hidden />
      <span><strong>{identity.label}</strong><small>{mask ? "Имена скрыты" : board.page.pageLabel} · {sections[p.main]}</small></span>
    </span>
    <span className="fp-prev">
      <button aria-label="Предыдущий диалог" disabled={!canBack} onClick={() => step(-1)}><ChevronLeft size={18}/></button>
      <span>{index >= 0 ? (index + 1) + " из " + count : "Вне списка"}</span>
      <button aria-label="Следующий диалог" disabled={!canNext} onClick={() => step(1)}><ChevronRight size={18}/></button>
    </span>
  </>}>
    <div className="fp-reader" data-narrow={narrow || undefined} data-summary-only={!canRead || undefined}>
      {canRead && <div className="fp-conversation" inert={narrow && pane !== "chat"}>
        {failed ? <div className="fp-blank" role="status">Источник недоступен или изменился.
          <button onClick={() => anchor ? (select(undefined), go(undefined)) : void history.refetch()}>{anchor ? "К последним репликам" : "Повторить"}</button></div>
          : history.isPending ? <div className="fp-blank">Загрузка переписки…</div>
            : <Transcript name={identity.name} messages={messages} target={target} busy={history.isFetching}
              hasMore={history.hasNextPage} loadingMore={history.isFetchingNextPage} loadMore={() => void history.fetchNextPage()}
              annotate={writable ? (message) => annotate(message.ref!) : undefined}/>}
        <div className="fp-chat-foot"><LockKeyhole size={14} />Архив · МСК
          {anchor && <button className="cr-link" onClick={() => { go(undefined); select(undefined); }}>К последним репликам</button>}
          {!anchor && p.gap && <span>{p.gapLabel}</span>}
        </div>
      </div>}
      <div className="fp-tabs" role="group" aria-label="Разделы диалога">
        {canRead && narrow && <button aria-pressed={pane === "chat"} onClick={() => show("chat")}>Чат</button>}
        <button aria-pressed={pane === "story" || !narrow && pane === "chat"} onClick={back}>Контекст</button>
        {canRead && <button aria-pressed={pane === "manage"} onClick={() => { edit(undefined); show("manage"); }}>Команда и даты</button>}
        {canRead && <a className="fp-profile" target="_blank" rel="noopener noreferrer" href={fanCardHref(board.page.pageLabel, board.page.platform, row.ref)}>
          Карточка <ArrowUpRight size={14}/></a>}
      </div>
      <aside key={pane + (editor?.ref ?? "")} className="fp-scroll" inert={narrow && pane === "chat"} aria-label="Индикаторы диалога">
        <div className="fp-facts cr-details">
          {mask ? <p>Имена и переписка скрыты</p> : failed && canRead ? <p>Не удалось подтвердить доступ к источнику.</p> :
            pane === "manage" && writable ? editor ? (
              editor.basis !== p.basis || editor.ref && !chosen?.source ? <section>Данные изменились или источник ещё не записан.
                <button className="cr-link" onClick={back}>Вернуться</button></section>
                : <Editor key={editor.ref} p={p} save={save} initial={editor.tag} message={chosen} cancel={back}/>
            ) : <>
              <Assignment key={[p.w.holder?.revision, p.w.remind?.revision].join(".")} p={p} save={save}/>
              <TeamDate key={row.teamDate?.revision} row={row} board={board} shared />
              <section>
                <h3>Границы общения</h3>
                {p.w.restricted || (p.limit && p.w.boundary?.page !== board.page.pageLabel)
                  ? <p>Ограничение команды с другой страницы.</p> : p.limit && p.w.boundary
                    ? <><p>{rules[p.limit]} · {p.w.boundary.memo ?? "Нет источника"}</p>
                      {p.w.manager || p.w.boundary.mine ? <button className="cr-link" disabled={save.isPending}
                        onClick={() => confirm ? save.mutate({ slot: "boundary", rule: null }) : ask(true)}>
                        {confirm ? "Подтвердить снятие для команды" : "Снять ограничение"}</button>
                        : <small>Снять ограничение может автор или тимлид</small>}
                      {confirm && <button className="cr-link" onClick={() => ask(false)}>Отмена</button>}</>
                    : <><button className="cr-link" onClick={() => edit({ basis: p.basis })}>Поставить паузу до даты</button>
                      <small>Чтобы подтвердить просьбу о дистанции, выберите «+ Пометка» у реплики фана.</small></>}
              </section>
            </> : <Notes p={p} ranks={ranks} jump={jump} writable={writable} edit={annotate} clear={(slot) => save.mutate({ slot, note: null })} />}
        </div>
      </aside>
      {writable && <WorkControls p={p} save={save} manage={() => { edit(undefined); show("manage"); }}
        elapsed={() => Math.min(3_600_000, Math.round(performance.now() - started.current))} />}
    </div>
  </Modal>;
}
