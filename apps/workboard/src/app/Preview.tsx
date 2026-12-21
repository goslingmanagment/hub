import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight, Eye, LockKeyhole, Search, X } from "lucide-react";
import { useRef, useState } from "react";
import { useLocation } from "react-router";
import { ErrorState, Modal, Spinner } from "@agency_hub_core/ui";

import { previewChatters } from "@/shared/hub";
import { useOwnName } from "@/shared/identity";
import { useMe } from "@/shared/useMe";
import { beta, ownerHome, previewHref, previewId } from "./edition.js";
import "./preview.css";

function useChatters(enabled: boolean) {
  return useQuery({ queryKey: ["owner", "preview-chatters"], queryFn: previewChatters, enabled });
}

const normalize = (text: string) => text.toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/@/g, "").trim();
const newTab = { target: "_blank", rel: "noopener noreferrer" };

function Picker({ close }: { close: () => void }) {
  const { data, isLoading, isError, refetch, isFetching } = useChatters(true);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const terms = normalize(query).split(/\s+/);
  const rows = data?.chatters.filter(({ name, username, pages }) => {
    const haystack = normalize([name, username, ...pages].join(" "));
    return terms.every((term) => haystack.includes(term));
  });
  const changing = previewId !== null;
  const Icon = changing ? ChevronRight : ArrowUpRight;
  return (
    <Modal title="Глазами чаттера" onClose={close} className="wb-preview-picker">
      <p className="wb-preview-help">
        {changing ? "Выберите, чью главную открыть в этой вкладке." : "Главная чаттера откроется в новой вкладке."}
        {" "}Только просмотр, без действий от его имени.
      </p>
      <div className="wb-preview-search">
        <Search size={18} aria-hidden />
        <input ref={input} data-autofocus value={query} autoComplete="off" placeholder="Имя, логин или страница"
          aria-label="Имя, логин или страница" onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            const first = list.current?.querySelector("a");
            if (event.key === "Enter" && rows?.length === 1) first?.click();
            if (event.key === "ArrowDown" && first) { event.preventDefault(); first.focus(); }
          }} />
        {query && <button aria-label="Очистить поиск" onClick={() => { setQuery(""); input.current?.focus(); }}><X size={16} aria-hidden /></button>}
      </div>
      {isLoading ? <div className="wb-preview-empty" role="status"><Spinner /> Загружаем чаттеров…</div>
        : isError ? <ErrorState onRetry={() => void refetch()} retrying={isFetching}>Не удалось получить список чаттеров.</ErrorState>
        : !rows?.length ? <div className="wb-preview-empty" role="status">{data?.chatters.length ? "Совпадений нет. Попробуйте другое имя или логин." : "Нет активных чаттеров."}</div>
        : <div ref={list} className="wb-preview-choices" onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const links = Array.from(event.currentTarget.querySelectorAll("a"));
          const index = links.findIndex((link) => link === document.activeElement);
          if (index < 0) return;
          event.preventDefault();
          if (event.key === "ArrowDown") links[index + 1]?.focus();
          else (links[index - 1] ?? input.current)?.focus();
        }}>
          {rows.map(({ id, name, username, pages }) => (
            <a key={id} href={previewHref(id)} {...(changing ? {} : newTab)} aria-current={previewId === id || undefined}
              onClick={(event) => {
                if (previewId === id) { event.preventDefault(); close(); }
                else if (!changing) close();
              }}>
              <span className="wb-preview-avatar" aria-hidden>{name.slice(0, 1).toUpperCase()}</span>
              <span className="wb-preview-login">
                <strong>{name}</strong>
                <span title={[username, ...pages].join(" · ")}>@{username}{pages.length > 0 && " · " + pages.join(", ")}</span>
              </span>
              {previewId === id ? <Check size={18} aria-label="Сейчас открыт" /> : <Icon size={17} aria-hidden />}
            </a>
          ))}
        </div>}
    </Modal>
  );
}

export function PreviewButton({ current }: { current?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="wb-preview-open" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        <Eye size={17} aria-hidden />
        {current ? <><span>{current}</span><ChevronDown size={15} aria-hidden /></> : <span>Глазами чаттера</span>}
      </button>
      {open && <Picker close={() => setOpen(false)} />}
    </>
  );
}

/** A sales row can also belong to a lead, a disabled or a merged login. Offer only an exact eligible match. */
export function PreviewLink({ login }: { login: string }) {
  const me = useMe();
  const enabled = beta && me.fullOwner && !!login;
  const chatters = useChatters(enabled);
  const person = enabled && chatters.data?.chatters.find((row) => String(row.id) === login);
  if (!person) return null;
  return (
    <a className="wb-preview-direct" href={previewHref(person.id)} {...newTab} title={"Главная · " + person.name + " (@" + person.username + ")"}>
      <Eye size={16} aria-hidden /> Глазами чаттера <ArrowUpRight size={14} aria-hidden />
    </a>
  );
}

export function PreviewBar() {
  const name = useOwnName();
  const { user } = useMe();
  const { pathname } = useLocation();
  const home = pathname.replace(/\/$/, "") === "/today";
  return (
    <div className="wb-preview-bar" role="region" aria-label="Просмотр от лица чаттера">
      <div>
        <PreviewButton current={name ?? user?.username ?? "Чаттер"} />
        <span className="wb-preview-read"><LockKeyhole size={13} aria-hidden />Только просмотр</span>
        {home && <span className="wb-preview-note">Метрики и цель по умолчанию. Личные настройки хранятся на устройстве чаттера.</span>}
        <a href={ownerHome} className="wb-preview-return"><ArrowLeft size={16} aria-hidden />Вернуться к себе</a>
      </div>
    </div>
  );
}

export function PreviewFoot() {
  const { user } = useMe();
  const name = useOwnName();
  return (
    <div className="wb-preview-foot">
      <span><Eye size={15} aria-hidden />Только просмотр</span>
      <b>{name}</b>
      <span>@{user?.username}</span>
      <a href={ownerHome}><ArrowLeft size={15} aria-hidden />К себе</a>
    </div>
  );
}
