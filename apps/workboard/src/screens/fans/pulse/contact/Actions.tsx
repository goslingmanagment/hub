import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Bell, Check, UserRoundCheck } from "lucide-react";
import { toast } from "sonner";
import type { ContactBody, FanPulseHistory } from "@agency_hub_core/contracts";
import { moscowDayOfMs, type ContactLimit, type ContactTag } from "@agency_hub_core/shared";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { kernel } from "@/shared/hub";
import { useMe } from "@/shared/useMe";
import { day, when } from "../../sources/model.js";
import { DAY, rules, type Person } from "./model.js";

export type Message = FanPulseHistory["messages"][number];
type Change = ContactBody["change"];
export const notes: Record<ContactTag, string> = { topic: "Тема", event: "Событие", nuance: "Что учесть", promise: "Обещание" };
const tomorrow = (p: Person) => moscowDayOfMs(Date.parse(p.board.asOf) + DAY);
const revision = (p: Person, slot: Change["slot"]) => p.w[slot]?.revision ?? 0;
const noteSlot = (slot: Change["slot"]): slot is ContactTag => slot in notes;
export function useSave(p: Person, close: () => void) {
  const { pageLabel } = p.board.page;
  return useMutation({
    mutationFn: (change: Change) => kernel.fanContact({
      params: { pageLabel, member: String(p.row.member) },
      body: { conversation: p.row.conversation!, tail: p.row.tail!, revision: revision(p, change.slot), change },
    }),
    retry: false, networkMode: "always", meta: { suppressGlobalError: true },
    onSuccess: (_, change) => {
      close();
      toast.success(change.slot === "holder" ? (
        change.to === "me" ? "Теперь диалог у вас" : change.to ? "Диалог передан" : "Закрепление снято"
      ) : change.slot === "remind" ? (change.day ? "Напоминание только вам · " + day(change.day) : "Напоминание снято")
        : change.slot === "seen" ? (change.basis ? "Отмечено у вас" : "Отметка снята")
          : noteSlot(change.slot) ? "Пометка обновлена" : "Граница обновлена для команды");
    },
    onError: (error) => toast.error(hubErrorStatus(error) === 409
      ? "Состояние уже изменилось или у вас нет права на эту правку. Сверьте карточку."
      : "Изменение не подтверждено. Обновите данные и проверьте карточку."),
  });
}
type Save = ReturnType<typeof useSave>;

export function WorkControls({ p, save, elapsed, manage }: {
  p: Person; save: Save; elapsed: () => number; manage: () => void;
}) {
  const holder = p.w.holder;
  return <div className="cr-controls">
    <button className="wb-hot" disabled={save.isPending} onClick={() => holder?.active ? manage() : save.mutate({ slot: "holder", to: "me" })}>
      <UserRoundCheck size={16}/>{holder?.active ? holder.mine ? "У меня" : "Кто ведёт" : "Беру"}
    </button>
    <button aria-pressed={p.seen} disabled={save.isPending} onClick={() =>
      save.mutate({ slot: "seen", basis: p.seen ? null : p.basis, ...(!p.seen && { elapsedMs: elapsed() }) })}>
      <Check size={16}/>{p.seen ? "Просмотрено" : "Просмотрел"}
    </button>
    <button disabled={save.isPending} onClick={manage}><Bell size={16}/>{p.w.remind?.day ? day(p.w.remind.day) : "Напомнить мне"}</button>
  </div>;
}

export function Assignment({ p, save }: { p: Person; save: Save }) {
  const { pageLabel } = p.board.page;
  const { user } = useMe();
  const { holder, remind } = p.w;
  const edit = holder?.active && holder.page === pageLabel && (holder.mine || p.w.manager);
  const hands = useQuery({
    queryKey: ["fanContactHands", user?.id, pageLabel],
    queryFn: ({ signal }) => kernel.fanContactHands({ params: { pageLabel } }, { signal }),
    enabled: !!edit, retry: false, gcTime: 0, meta: { suppressGlobalError: true },
  });
  const others = hands.data?.hands.filter((hand) => hand.id !== user?.id);
  const [to, setTo] = useState("");
  const first = tomorrow(p);
  const [date, setDate] = useState(remind?.day && remind.day >= first ? remind.day : first);
  return <>
    <section>
      <h3>Кто ведёт</h3>
      <p>{holder?.active ? holder.hidden ? "В работе у команды на другой странице" :
        (holder.mine ? "Вы" : holder.name ?? "Коллега") + " · " + holder.page + " · " + when(holder.at ?? null) : "Пока никто не взял"}</p>
      {edit && <>
        {hands.isError ? <small>Не удалось загрузить список коллег</small> : <form onSubmit={(e) => {
          e.preventDefault();
          if (to) save.mutate({ slot: "holder", to: Number(to) });
        }}>
          {others?.length === 0 ? <small>У других чаттеров сейчас нет доступа к этой странице.</small> : <label>Передать диалог<select required value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Выберите коллегу</option>
            {others?.map((hand) => <option key={hand.id} value={hand.id}>{hand.name}</option>)}
          </select></label>}
          <div>{!!others?.length && <button type="submit" disabled={!to || save.isPending}>Передать</button>}
            <button type="button" disabled={save.isPending} onClick={() => save.mutate({ slot: "holder", to: null })}>Снять закрепление</button></div>
        </form>}
      </>}
      <small>Одно закрепление на страницах модели на этой платформе. После личного ответа команда увидит, кто написал.</small>
    </section>
    <section>
      <h3>Напомнить мне</h3>
      {remind?.day && <p>Личная дата · {day(remind.day)}</p>}
      <form onSubmit={(e) => { e.preventDefault(); save.mutate({ slot: "remind", day: date }); }}>
        <label>День по Москве<input type="date" min={first} required value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <div><button type="submit" disabled={save.isPending || date < first}>{remind?.day ? "Перенести" : "Сохранить"}</button>
          {remind?.day && <button type="button" disabled={save.isPending} onClick={() => save.mutate({ slot: "remind", day: null })}>Снять напоминание</button>}</div>
      </form>
      <small>В этот день диалог появится у вас в «На смену». Входящие и обещания видны сразу. Ничего не отправляется.</small>
    </section>
  </>;
}

export function Editor({ p, save, message, initial, cancel }: {
  p: Person; save: Save; message?: Message | undefined; initial?: ContactTag | undefined; cancel: () => void;
}) {
  const [kind, pick] = useState<ContactTag | ContactLimit>(message ? initial ?? "topic" : "pause");
  const [text, write] = useState(initial ? p.w[initial]?.memo ?? "" : "");
  const [date, setDate] = useState(initial ? p.w[initial]?.day ?? "" : "");
  const [confirmed, confirm] = useState(false);
  const limited = kind === "stop" || kind === "initiative" || kind === "pause";
  const dated = kind === "pause" || kind === "event" || kind === "promise";
  const source = message?.source;
  const body = text.trim();
  const busy = save.isPending;
  const stale = message && !source;
  function submit() {
    if (busy || !body || stale) return;
    if (kind === "pause") save.mutate({ slot: "boundary", rule: { condition: kind, memo: body, day: date } });
    else if (!source) return;
    else if (kind === "stop" || kind === "initiative") {
      if (message.kind === "fan") save.mutate({ slot: "boundary", rule: { condition: kind, memo: body, source } });
    } else save.mutate({ slot: kind, note: { source, memo: body, day: dated && date ? date : null } });
  }
  return <section className="cr-editor">
    <h3>{message ? "Пометка к реплике" : "Пауза для команды"}</h3>
    {message && <><small>{message.kind === "fan" ? "Фан" : message.sender ?? "Команда"} · {when(message.at)}</small>
      <blockquote>{message.text || "Вложение"}</blockquote></>}
    <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {message && <label>Что запомнить<select value={kind} onChange={(e) => {
        pick(e.target.value as typeof kind); confirm(false); write(""); setDate("");
      }}>
        {Object.entries(notes).map(([v, s]) => <option key={v} value={v}>{s}</option>)}
        {message.kind === "fan" && !p.limit && !p.w.restricted && <><option value="initiative">{rules.initiative}</option><option value="stop">{rules.stop}</option></>}
      </select></label>}
      <label>{limited ? "Основание" : "Коротко для коллег"}<textarea rows={3} value={text} onChange={(e) => write(e.target.value)} maxLength={200} required /></label>
      {dated && <label>{limited ? "Пауза до начала дня по Москве" : "Дата в чате, если известна"}
        <input type="date" value={date} required={limited} min={limited ? tomorrow(p) : undefined} onChange={(e) => setDate(e.target.value)} /></label>}
      {limited && <label className="cr-confirm"><input type="checkbox" checked={confirmed} required onChange={(e) => confirm(e.target.checked)}/>
        Подтверждаю ограничение для всех страниц этой модели на платформе. Оно повлияет и на задания.</label>}
      {!limited && <small>Коллеги увидят вашу подпись и смогут открыть источник. Изменится только пометка к диалогу.</small>}
      <div>
        <button type="submit" disabled={!!stale || busy || !body || limited && !confirmed}>{limited ? "Установить границу" : "Сохранить"}</button>
        {!limited && source && <button type="button" disabled={busy} onClick={() =>
          save.mutate({ slot: kind, note: { source, memo: null, day: null } })}>Не показывать подсказку</button>}
        <button type="button" onClick={cancel}>Отмена</button>
      </div>
    </form>
  </section>;
}
