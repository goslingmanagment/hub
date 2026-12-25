import { useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { PageBrowserDraftView, PageBrowserEnvBody, PageBrowserProxyCheckBody } from "@agency_hub_core/contracts";
import type { PastedProxyOrder } from "@agency_hub_core/shared";
import { Button, Card, Field, LinkButton, Notice, Select, TextInput } from "@agency_hub_core/ui";

import { savePageBrowserDraft, usePageBrowserDrafts } from "@/api/pageBrowserDrafts";
import { PageHeader } from "@/components/ui/PageHeader";
import { ServerAdminCommand } from "@/components/shared/ServerAdminCommand";
import { ConnectSteps } from "./ConnectSteps.js";
import { pageBrowserErrorText } from "./pageBrowserErrors.js";
import { EnvForm, ProxyCheckPanel, ProxyPasteField, useProxyCheck } from "./proxyEntryParts.js";
import {
  asSocks5Text,
  EMPTY_ENV_FIELDS,
  envFieldsOf,
  envLine,
  envOfFields,
  maskedLine,
  pastedProxyOf,
  proxyPreviewOf,
  type EnvFields,
} from "./proxyEntryView.js";

// A page's server browser started in the dashboard (Project Browser, owner
// decision 2026-10-15): whose browser it is (a new page's, by its label, or
// an existing page that moves to its browser), the proxy pasted in one field
// and checked as antidetect browsers do, the environment proposed from the
// proxy's exit and confirmed — a draft. `scripts/deploy-page-browser.sh
// add-profile` then makes the browser from it with nothing typed on the
// server. The pasted proxy lives in this page's state until it is saved,
// then the field is emptied; Hub keeps it sealed and never sends it back.

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

function sameEnv(fields: EnvFields, env: PageBrowserEnvBody | null): boolean {
  if (env === null) return false;
  const other = envFieldsOf(env);
  return (Object.keys(other) as Array<keyof EnvFields>).every((key) => other[key] === fields[key]);
}

export function PageBrowserDraftPage() {
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const drafts = usePageBrowserDrafts();
  const editing = params.get("name");
  const [kind, setKind] = useState<"new" | "existing">(params.get("forPage") !== null ? "existing" : "new");
  const [name, setName] = useState(editing ?? "");
  const [pageLabel, setPageLabel] = useState(params.get("forPage") ?? "");
  const [text, setText] = useState("");
  const [order, setOrder] = useState<PastedProxyOrder | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [fields, setFields] = useState<EnvFields>(EMPTY_ENV_FIELDS);
  const [proposal, setProposal] = useState<PageBrowserEnvBody | null>(null);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<PageBrowserDraftView | null>(null);
  const [loaded, setLoaded] = useState(false);
  // The draft's revision this page edits (null: a new draft): a save over
  // another one is refused (Astra's review of PR #627, round 2).
  const [expectedRevision, setExpectedRevision] = useState<number | null>(null);
  const check = useProxyCheck();
  const [envOpen, setEnvOpen] = useState(false);

  // An edit: the draft as saved (its proxy stays sealed in Hub).
  const draft = editing === null ? null : drafts.data?.drafts.find((item) => item.name === editing) ?? null;
  useEffect(() => {
    if (loaded || draft === null) return;
    setLoaded(true);
    setExpectedRevision(draft.revision);
    setKind(draft.page === null ? "new" : "existing");
    setName(draft.name);
    if (draft.page !== null) setPageLabel(draft.page.label);
    if (draft.env !== null) setFields(envFieldsOf(draft.env));
  }, [draft, loaded]);

  const pages = drafts.data?.pages ?? [];
  // An existing page that moves to its browser has none yet: it is listed
  // until add-profile binds one to it.
  const chosenPage = kind === "existing" ? pages.find((page) => page.label === pageLabel) ?? null : null;
  const storedProxy = kind === "new" && draft !== null && draft.page === null ? draft.proxy : null;
  const pasting = kind === "new" && (storedProxy === null || replacing);
  const preview = proxyPreviewOf(text, order);
  const browserName = kind === "new" ? name.trim() : pageLabel;
  const nameProblem = kind === "new" && browserName !== "" && !NAME.test(browserName)
    ? "Название — строчные латинские буквы, цифры и дефис (как у страниц: mia-2)"
    : null;
  const env = envOfFields(fields);
  const envTyped = Object.values(fields).some((value) => value.trim() !== "");
  const proxyReady = kind === "existing" ? chosenPage?.proxy != null : pasting ? preview.kind === "parsed" && preview.problem === null : storedProxy !== null;
  // Saved only after a check of the proxy as it stands that logged in
  // through it: the address it connected to is the one stored.
  const checkId = check.result?.checkId ?? null;
  const canSave = !pending && env.env !== null && browserName !== "" && nameProblem === null && proxyReady && checkId !== null;

  const source = (): PageBrowserProxyCheckBody["source"] | null => {
    if (kind === "existing") return pageLabel === "" ? null : { kind: "page", pageLabel };
    if (pasting) return preview.kind === "parsed" ? { kind: "text", proxy: pastedProxyOf(text, order) } : null;
    return editing === null ? null : { kind: "draft", name: editing };
  };
  const runCheck = () => {
    const what = source();
    if (what === null) return;
    void check.run(what).then((answer) => {
      if (answer?.env == null) return;
      // The proposal fills the fields the owner has not typed himself.
      if (sameEnv(fields, proposal) || !envTyped) setFields(envFieldsOf(answer.env));
      setProposal(answer.env);
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSave || env.env === null || checkId === null) return;
    setPending(true);
    setProblem(null);
    savePageBrowserDraft(qc, browserName, { existingPage: kind === "existing", ...(pasting ? { proxy: pastedProxyOf(text, order) } : {}), env: env.env, checkId, expectedRevision })
      .then((answer) => {
        // The proxy's password leaves this page: Hub keeps it sealed.
        setText("");
        setOrder(null);
        setReplacing(false);
        check.reset();
        setExpectedRevision(answer.revision);
        setSaved(answer);
      }, (error: unknown) => setProblem(pageBrowserErrorText(error)))
      .finally(() => setPending(false));
  };

  if (saved !== null) {
    return (
      <div className="connect-page">
        <PageHeader title={`Браузер ${saved.name}: черновик сохранён`} />
        <ConnectSteps states={["done", "current", "locked", "locked", "locked"]} />
        <Card title="Что дальше" className="max-w-[768px]">
          <ol className="connect-next">
            <li>
              <p>Администратор сервера создаёт браузер по этому черновику: прокси и окружение он возьмёт отсюда.</p>
              <ServerAdminCommand text="Команда на рабочей машине, прокси и окружение вводить не нужно:" command={saved.command} />
            </li>
            <li>
              {saved.page === null
                ? "Браузер появится в «Настройки → Модели и страницы» в блоке «Незавершённые подключения»: там выходной IP, вход в Fansly, проверка аккаунта и создание страницы."
                : `Браузер сразу привяжется к странице ${saved.page.label}. Дальше её выходной IP и переход на браузер.`}
            </li>
          </ol>
          {saved.proxy !== null && <p className="ui-field__hint">Прокси: <span className="font-mono">{maskedLine(saved.proxy)}</span>. Пароль хранится зашифрованным и сюда не возвращается.</p>}
        </Card>
        <div className="connect-actions">
          <LinkButton variant="primary" to="/settings/pages">К моделям и страницам</LinkButton>
          <Button onClick={() => setSaved(null)}>Изменить черновик</Button>
        </div>
      </div>
    );
  }

  const showEnvForm = envOpen || (env.problem !== null && envTyped);
  return (
    <div className="connect-page">
      <PageHeader
        title={editing === null ? "Подключить страницу Fansly" : `Браузер ${editing}`}
        description="Проверьте прокси и подтвердите окружение. По черновику администратор создаст браузер."
      />
      <ConnectSteps states={["current", "locked", "locked", "locked", "locked"]} />
      {editing !== null && drafts.isError && !drafts.data && (
        <Notice tone="warning" action={<Button size="sm" onClick={() => void drafts.refetch()}>Повторить</Button>}>
          Не удалось загрузить черновик. Показана пустая форма.
        </Notice>
      )}
      <form onSubmit={submit} autoComplete="off" className="connect-cards">
        <Card title="Страница">
          <div className="connect-radios" role="radiogroup" aria-label="Тип подключения">
            <label><input type="radio" checked={kind === "new"} onChange={() => { setKind("new"); check.reset(); }} disabled={editing !== null} /> Новая страница</label>
            <label><input type="radio" checked={kind === "existing"} onChange={() => { setKind("existing"); check.reset(); }} disabled={editing !== null} /> Уже есть в Hub</label>
          </div>
          {kind === "new" ? (
            <Field label="Название страницы" hint={nameProblem === null ? "Так же будет называться браузер на сервере." : undefined} error={nameProblem} className="connect-input">
              {(control) => (
                <TextInput
                  {...control}
                  value={name}
                  onChange={(event) => setName(event.target.value.toLowerCase())}
                  placeholder="mia-2"
                  disabled={editing !== null}
                  spellCheck={false}
                />
              )}
            </Field>
          ) : (
            <Field label="Страница" className="connect-input">
              {(control) => (
                <Select {...control} value={pageLabel} onChange={(event) => { setPageLabel(event.target.value); check.reset(); }} disabled={editing !== null}>
                  <option value="">Выберите страницу</option>
                  {pages.map((page) => <option key={page.pageId} value={page.label}>{page.label}</option>)}
                </Select>
              )}
            </Field>
          )}
        </Card>

        <Card title="Прокси">
          {kind === "existing" ? (
            chosenPage === null ? (
              <p className="login-text">Выберите страницу: браузер выйдет через её собственную прокси.</p>
            ) : chosenPage.proxy === null ? (
              <p role="alert" className="ui-field__error">У страницы {chosenPage.label} нет прокси, а задать его из консоли сейчас нельзя. Это делает администратор сервера.</p>
            ) : (
              <p className="login-text">
                Прокси страницы: <span className="font-mono text-ink">{maskedLine(chosenPage.proxy)}</span>. Браузер выйдет через неё.
              </p>
            )
          ) : (
            <>
              {storedProxy !== null && (
                <div className="connect-line">
                  <span>Сохранена: <span className="font-mono text-ink">{maskedLine(storedProxy)}</span></span>
                  <Button size="sm" onClick={() => { setReplacing(!replacing); setText(""); check.reset(); }}>
                    {replacing ? "Оставить сохранённую" : "Заменить"}
                  </Button>
                </div>
              )}
              {pasting && (
                <ProxyPasteField
                  label="Прокси новой страницы"
                  text={text}
                  onText={(value) => { setText(value); check.reset(); setProposal(null); }}
                  order={order}
                  onOrder={setOrder}
                  disabled={pending}
                />
              )}
            </>
          )}
          <ProxyCheckPanel
            check={check}
            onCheck={runCheck}
            disabled={source() === null}
            onUseAsSocks5={pasting ? () => {
              const socks = asSocks5Text(text, order);
              if (socks !== null) {
                setText(socks);
                check.reset();
              }
            } : undefined}
          />
        </Card>

        <Card
          title="Окружение браузера"
          className="connect-wide"
          actions={!showEnvForm && env.env !== null ? <Button size="sm" onClick={() => setEnvOpen(true)}>Изменить</Button> : undefined}
        >
          {showEnvForm ? (
            <EnvForm
              fields={fields}
              onFields={setFields}
              proposal={proposal}
              onTake={proposal !== null && !sameEnv(fields, proposal) ? () => setFields(envFieldsOf(proposal)) : undefined}
              problem={envTyped ? env.problem : null}
            />
          ) : env.env !== null ? (
            <div>
              <p className="connect-env">{envLine(env.env)}</p>
              <p className="ui-field__hint">{sameEnv(fields, proposal) ? "Подставлено по выходу прокси." : "Заполнено вручную."}</p>
            </div>
          ) : (
            <div className="connect-line">
              Hub предложит значения после проверки прокси.
              <Button size="sm" onClick={() => setEnvOpen(true)}>Заполнить вручную</Button>
            </div>
          )}
        </Card>

        <div className="connect-save connect-wide">
          <Button variant="primary" type="submit" loading={pending} disabled={!canSave}>{pending ? "Сохраняем…" : "Сохранить черновик"}</Button>
          {checkId === null && <p className="ui-field__hint">Сохранить можно после успешной проверки прокси: сохраняется адрес, к которому подключилась проверка.</p>}
          <p className="ui-field__hint">Пароль прокси уйдёт в Hub один раз и будет храниться зашифрованным. На этот экран он не возвращается.</p>
          {problem !== null && <p role="alert" className="ui-field__error">{problem}</p>}
        </div>
      </form>
    </div>
  );
}
