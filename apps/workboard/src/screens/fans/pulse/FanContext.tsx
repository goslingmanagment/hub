import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowUpRight } from "lucide-react";
import { kernel } from "@/shared/hub";
import { when } from "../sources/model.js";
import type { Row } from "./model.js";

const kinds = [
  ["promise", "Обещали"],
  ["agreement", "Договорились"],
  ["about", "О себе"],
] as const;

/** The fan card also covers linked accounts. Keep the notes and orders of this page beside its chat. */
export function FanContext({ row, user, pageLabel }: { row: Row; user: number; pageLabel: string }) {
  const { data, isError, isPaused, refetch } = useQuery({
    queryKey: ["pageFanCard", pageLabel, row.ref, "pulse", user, row.version],
    queryFn: ({ signal }) => kernel.pageFanCard({ params: { pageLabel, platformUserId: row.ref } }, { signal }),
    meta: { suppressGlobalError: true },
    retry: false, gcTime: 0, staleTime: 30_000, refetchOnWindowFocus: "always",
    // The same fan's: a message of theirs does not take the card away while it is read again.
    placeholderData: keepPreviousData,
  });
  if (isError || isPaused) return <p>Карточка фана недоступна. <button className="fp-jump" onClick={() => void refetch()}>Повторить</button></p>;
  if (!data?.known || data.pageLabel !== pageLabel || data.fanRef !== row.ref) return null;
  const alias = data.pages.find((p) => p.granted && p.pageLabel === pageLabel && p.fanRef === row.ref)?.alias;
  const orders = data.customs.filter((o) => o.granted && o.pageLabel === pageLabel && (o.state === "ordered" || o.state === "paid"));
  const facts = kinds.flatMap(([kind, label]) => data.facts
    .filter((f) => f.granted && f.pageLabel === pageLabel && f.kind === kind)
    .map((fact) => <li key={fact.id}>
      <small>{label} · {when(fact.messageAt ?? fact.createdAt)}{fact.source === "ai" ? " · ИИ" : fact.author && " · " + fact.author}</small>
      <p>{fact.text}</p>
    </li>));
  return <>
    {alias && alias !== row.name && <p>У команды · <b>{alias}</b></p>}
    {orders.length > 0 && <section className="fp-memory">
      <strong>Кастомы в работе</strong>
      <ul>{orders.map((order) => <li key={order.id}>
        <small>{order.code && <Link target="_blank" rel="noopener noreferrer" to={"/customs/" + order.code}>
          {order.code}<ArrowUpRight size={13} /></Link>} {order.stepLabel ?? (order.state === "paid" ? "Оплачен" : "Заказан")}</small>
        <p>{order.description}</p>
      </li>)}</ul>
    </section>}
    {facts.length > 0 && <section className="fp-memory">
      <strong>Из карточки фана</strong>
      <ul>{facts.slice(0, 3)}</ul>
      {facts.length > 3 && <details><summary>Ещё {facts.length - 3}</summary><ul>{facts.slice(3)}</ul></details>}
    </section>}
  </>;
}
