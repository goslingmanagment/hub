import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { ArrowLeftRight, ChevronRight, ChevronUp, KeyRound } from "lucide-react";
import { Heart, Send } from "@agency_hub_core/ui/icons";
import { Initials } from "@/components/ui/Initials";
import { Search } from "./Period";
import { Segmented } from "@agency_hub_core/ui";
import { PLATFORM_WORDS } from "@agency_hub_core/look/words";
import { Empty } from "./elements";
import {
  accountName, directoryHref, pagesText, supported, visibleModels,
  type Account, type Model, type Navigation,
} from "./directory";

function Network({ page }: { page: Account }) {
  const Icon = page.platform === "fansly" ? Heart : page.platform === "onlyfans" ? KeyRound : Send;
  return (
    <span className="tc-network" data-network={page.platform}>
      <Icon aria-hidden size={15} strokeWidth={2} />{PLATFORM_WORDS[page.platform]}
    </span>
  );
}

function ModelTitle({ model }: { model: Model }) {
  return (
    <div className="tc-model-title">
      <Initials name={model.name} />
      <h2>{model.name}</h2>
      <span>{pagesText(model.pages.length)}</span>
    </div>
  );
}

function SwitchPage({ models, selected, params }: { models: Model[]; selected: Account; params: URLSearchParams }) {
  const navigate = useNavigate();
  return (
    <label className="tc-switch-page">
      <ArrowLeftRight size={15} aria-hidden /><span>Сменить<span> страницу</span></span>
      <select aria-label="Сменить страницу" value={selected.label}
        onChange={(event) => {
          const page = models.flatMap((model) => model.pages).find((item) => item.label === event.target.value);
          if (page) navigate(directoryHref(params, page));
        }}>
        {models.map((model) => (
          <optgroup key={model.slug} label={model.name}>
            {model.pages.map((item) => (
              <option key={item.id} value={item.label} disabled={!supported(item)}>
                {item.label} · {PLATFORM_WORDS[item.platform]}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

function AccountRow({ page, params, current, models }: {
  page: Account; params: URLSearchParams; current: boolean; models: Model[];
}) {
  const name = accountName(page);
  const title = page.modelName + " · " + page.label + " · " + PLATFORM_WORDS[page.platform] + " " + name;
  const content = <>
    <Network page={page} />
    <b>{current && <span className="tc-parent">{page.modelName} · </span>}{page.label}</b>
    <span className="tc-user">{supported(page) ? name : "Нет данных"}</span>
  </>;
  if (!supported(page)) return (
    <div className="tc-account" aria-disabled="true" title="По этой странице нет статистики трафика">{content}</div>
  );
  return (
    <div className="tc-account-bar" data-active={current}>
      <Link to={directoryHref(params, current ? undefined : page)}
        className="tc-account" aria-label={title} title={current ? "Свернуть отчёт" : title}
        aria-current={current ? "page" : undefined} aria-expanded={current}
        aria-controls={current ? "tc-report" : undefined} data-page={page.label} preventScrollReset>
        {content}
        {current ? <ChevronUp size={18} aria-hidden /> : <ChevronRight size={17} aria-hidden />}
      </Link>
      {current && <SwitchPage models={models} selected={page} params={params} />}
    </div>
  );
}

interface DirectoryProps extends Navigation {
  models: Model[];
  selected: Account | null;
  children: ReactNode;
}

export function ModelDirectory({ models, selected, children, params, update }: DirectoryProps) {
  const navigate = useNavigate();
  const search = params.get("find") ?? "";
  const filter = params.get("network");
  const platform = filter === "fansly" || filter === "onlyfans" ? filter : "";
  const filtered = visibleModels(models, platform, search);
  const hidden = selected && !filtered.some((group) => group.pages.some((page) => page.id === selected.id));
  const visible = hidden ? models : filtered;
  const first = visible.flatMap((model) => model.pages).find(supported);
  const clear = { find: null, network: null, scope: null };
  return (
    <div className="tc-directory">
      <div className="tc-filters">
        <Segmented label="Платформа" value={platform} options={[
          { value: "", label: "Все" }, { value: "fansly", label: "Fansly" }, { value: "onlyfans", label: "OnlyFans" },
        ]} onChange={(network) => update({ network, scope: null })}
          // Pressed again, it closes the open report and brings the whole list back.
          reselect={[platform]} />
        <form role="search" onSubmit={(event) => {
          event.preventDefault();
          if (first) navigate(directoryHref(params, first));
        }}>
          <Search label="Модель, страница или @ник" initial={search}
            onChange={(find) => update({ find, scope: null })} />
        </form>
      </div>
      {!visible.length && <div className="ui-card">
        <Empty title="Страниц не найдено" description="Проверьте название модели, страницы или ник."
          reset={() => update(clear)} />
      </div>}
      <div className="tc-models">
        {visible.map((model) => (
          <section className="ui-card overflow-clip" aria-label={model.name} key={model.slug}>
            <ModelTitle model={model} />
            {model.pages.map((page) => (
              <div className="tc-choice" key={page.id}>
                <AccountRow page={page} params={params} current={selected?.id === page.id} models={models} />
                {selected?.id === page.id && children}
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
