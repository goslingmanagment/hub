import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CalendarClock } from "lucide-react";
import { toast } from "sonner";
import type { FanPulseDate, FanPulseList } from "@agency_hub_core/contracts";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { previewId } from "@/app/document";
import { kernel } from "@/shared/hub";
import { day } from "../sources/model.js";
import { pageKey } from "./pageData.js";
import type { Row } from "./model.js";

type Schedule = NonNullable<FanPulseDate["schedule"]>;
const labels = {
  request: "Фан просил написать",
  promise: "Проверить обещание",
  topic: "Вернуться к личной теме",
} satisfies Record<Schedule["purpose"], string>;

/** The shared check is independent of the two marks in the current tab. */
export function TeamDate({ row, user, board }: { row: Row; user: number; board: FanPulseList }) {
  const { pageLabel } = board.page;
  const client = useQueryClient();
  const current = row.teamDate?.schedule;
  // The input is a Moscow calendar day, regardless of the browser's time zone.
  const tomorrow = new Date(Date.parse(board.asOf) + (24 + 3) * 3_600_000).toISOString().slice(0, 10);
  const [editing, edit] = useState(false);
  const [date, setDate] = useState(current && current.day >= tomorrow ? current.day : tomorrow);
  const [purpose, choose] = useState<Schedule["purpose"]>(current?.purpose ?? "topic");
  const save = useMutation({
    mutationFn: (schedule: Schedule | null) => kernel.fanPulseDate({
      params: { pageLabel, member: String(row.member) },
      body: { conversation: row.conversation!, revision: row.teamDate?.revision ?? 0, schedule },
    }),
    retry: false, networkMode: "always", meta: { suppressGlobalError: true },
    onSuccess: (_, schedule) => {
      edit(false);
      toast.success(schedule ? "Проверка для команды · " + day(schedule.day) : "Дата проверки снята");
    },
    onError: (error) => toast.error(hubErrorStatus(error) === 409
      ? "Дата или чат уже изменились. Сверьте новое состояние."
      : hubErrorStatus(error) === 400 ? "Выберите будущий день по Москве." : "Не удалось подтвердить изменение даты. Проверьте очередь."),
    onSettled: async () => {
      await Promise.all([client.invalidateQueries({ queryKey: pageKey(user, pageLabel) }),
        client.invalidateQueries({ queryKey: ["fanPulsePages", user] })]);
    },
  });
  const busy = save.isPending;
  return <section className="fp-date">
    {current && <div><b>Проверка команды · {day(current.day)}</b> · {labels[current.purpose]}</div>}
    {previewId === null && !editing && <button type="button" disabled={busy} onClick={() => edit(true)}>
      <CalendarClock size={15}/>{current ? "Изменить или снять дату" : "Назначить проверку команде"}
    </button>}
    {editing && <form onSubmit={(event) => {
      event.preventDefault();
      if (!busy && date >= tomorrow) save.mutate({ day: date, purpose });
    }}>
      <label>День проверки · МСК<input type="date" min={tomorrow} required value={date} onChange={(event) => setDate(event.target.value)} /></label>
      <label>Повод<select value={purpose} onChange={(event) => choose(event.target.value as Schedule["purpose"])}>
        {Object.entries(labels).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select></label>
      <small>Чат вернётся в смену для проверки. Дата общая для страницы. Автоотправки нет.</small>
      <div>
        <button className="wb-hot" type="submit" disabled={busy || date < tomorrow}>Сохранить</button>
        {current && <button type="button" disabled={busy} onClick={() => save.mutate(null)}>Снять дату</button>}
        <button type="button" disabled={busy} onClick={() => edit(false)}>Отмена</button>
      </div>
    </form>}
  </section>;
}
