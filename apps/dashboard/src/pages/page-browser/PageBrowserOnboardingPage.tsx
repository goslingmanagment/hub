import { useState, type FormEvent, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Circle, Lock } from "lucide-react";
import { CircleCheck } from "@agency_hub_core/ui/icons";
import type { PageBrowserProfileResponse } from "@agency_hub_core/contracts";
import type { PastedProxyOrder } from "@agency_hub_core/shared";
import { Badge, Button, Card, Confirm, Disclosure, EmptyState, ErrorState, Field, LinkButton, Notice, Select, Skeleton, TextInput, type Tone } from "@agency_hub_core/ui";

import {
  pageBrowserProfileScreenshotUrl,
  sendPageBrowserProfileProxy,
  useClosePageBrowserProfile,
  useCreatePageThroughBrowser,
  useFinishPageBrowserProfileLogin,
  usePageBrowserProfile,
  usePageBrowserProfileLoginStep,
  usePinPageBrowserProfile,
  useStartPageBrowserProfileLogin,
  useVerifyPageBrowserProfile,
} from "@/api/pageBrowserOnboarding";
import { useAdminModels } from "@/api/adminPages";
import { KernelApiError } from "@/api/sdk";
import { PageHeader } from "@/components/ui/PageHeader";
import { buildPageRoute } from "@/lib/navigation";
import { ServerAdminCommand } from "@/components/shared/ServerAdminCommand";
import { BrowserScreenLink, LiveScreenshot, LoginForm, LoginProblem, LoginWait, OpenLoginDialog, UnknownScreen } from "./loginParts.js";
import { browserHalted, browserStatusOf, onboardingStepsOf, profileLoginViewOf, stopReasonCode, type StepState } from "./pageBrowserOnboardingView.js";
import { ConnectSteps } from "./ConnectSteps.js";
import { pageBrowserErrorText } from "./pageBrowserErrors.js";
import { ProxyCheckPanel, ProxyPasteField, useProxyCheck } from "./proxyEntryParts.js";
import { asSocks5Text, envLine, maskedLine, pastedProxyOf, proxyPreviewOf } from "./proxyEntryView.js";
import { loginChipOf, stepProblemText, type LoginView } from "./pageBrowserLoginView.js";

// A new page connected through its own server browser (Project Browser plan
// §3.2 «Подключение новой страницы через браузер»; PR 16): the profile that
// `deploy-page-browser.sh add-profile` made from the owner's draft, its
// proxy (given in the draft; checked again or replaced here in one pasted
// field — owner decision 2026-10-15), the exit IP its browser checks itself,
// the owner's login through PR 15's form, the account read through the
// browser, the page created and bound. What is typed — the proxy's password,
// the login, the password, the code — goes straight to the API and is kept
// nowhere here.

/** A step's card: a check, a ring or a lock before its name; its number is on the strip above. */
function StepCard({ title, state, chip, children }: { title: string; state: StepState; chip?: { label: string; tone: Tone } | undefined; children: ReactNode }) {
  const Icon = state === "done" ? CircleCheck : state === "locked" ? Lock : Circle;
  return (
    <Card
      className={`step-card step-card-${state}`}
      title={<><Icon size={state === "locked" ? 16 : 18} aria-hidden /> {title}</>}
      actions={chip && <Badge tone={chip.tone}>{chip.label}</Badge>}
    >
      {children}
    </Card>
  );
}

function ProxyStep({ data, state, onExitIp }: { data: PageBrowserProfileResponse; state: StepState; onExitIp: (ip: string | null) => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [order, setOrder] = useState<PastedProxyOrder | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const check = useProxyCheck();
  const editable = data.login.state !== "login" && data.login.state !== "closing";
  const pasting = editable && (data.proxy === null || replacing);
  const preview = proxyPreviewOf(text, order);
  // Saved only after a check of this very text that logged in through it:
  // the address it connected to is the one kept.
  const checkId = pasting ? check.result?.checkId ?? null : null;
  const ready = preview.kind === "parsed" && preview.problem === null && checkId !== null;
  const runCheck = () => {
    const source = pasting
      ? (preview.kind === "parsed" ? { kind: "text" as const, proxy: pastedProxyOf(text, order) } : null)
      : { kind: "profile" as const, profileId: data.profile.profileId };
    if (source === null) return;
    void check.run(source).then((answer) => onExitIp(answer?.ok === true && answer.exit !== null ? answer.exit.ip : null));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || pending || checkId === null) return;
    setPending(true);
    setProblem(null);
    const proxy = pastedProxyOf(text, order);
    // The proxy's password leaves the field at once: it goes to the API, and
    // nothing keeps it after (no query cache).
    setText("");
    setOrder(null);
    sendPageBrowserProfileProxy(qc, data.profile.profileId, proxy, checkId)
      .then(() => { setReplacing(false); check.reset(); }, (error: unknown) => setProblem(pageBrowserErrorText(error)))
      .finally(() => setPending(false));
  };
  // First the check, then the save: the address it connected to is the one kept.
  const checkPanel = (
    <ProxyCheckPanel
      check={check}
      onCheck={runCheck}
      disabled={pasting ? preview.kind !== "parsed" : data.proxy === null}
      onUseAsSocks5={pasting ? () => {
        const socks = asSocks5Text(text, order);
        if (socks !== null) {
          setText(socks);
          check.reset();
        }
      } : undefined}
    />
  );
  return (
    <StepCard title="Прокси" state={state}>
      <div className="space-y-1">
        {data.proxy !== null && (
          <p className="connect-env font-mono">{data.proxy.masked !== null ? maskedLine(data.proxy.masked) : data.proxy.url}</p>
        )}
        {data.socksEndpoint !== null && (
          <p className="ui-field__hint">Браузер создан для SOCKS5 <span className="font-mono">{data.socksEndpoint}</span>: другую прокси он не пропустит.</p>
        )}
        {data.env !== null && <p className="ui-field__hint">Окружение браузера: {envLine(data.env)}</p>}
      </div>
      {pasting ? (
        <form onSubmit={submit} autoComplete="off">
          <ProxyPasteField
            label={data.proxy === null ? "Прокси этой страницы" : "Новая прокси: тот же SOCKS5, другой логин или пароль"}
            text={text}
            onText={(value) => { setText(value); check.reset(); }}
            order={order}
            onOrder={setOrder}
            disabled={pending}
          />
          {checkPanel}
          <div className="connect-actions">
            <Button variant="primary" type="submit" loading={pending} disabled={!ready}>{pending ? "Сохраняем…" : "Сохранить"}</Button>
            {data.proxy !== null && <Button onClick={() => { setReplacing(false); setText(""); check.reset(); }}>Отмена</Button>}
            {checkId === null && preview.kind === "parsed" && <span className="ui-field__hint">Сохранить можно после успешной проверки этой прокси</span>}
          </div>
        </form>
      ) : checkPanel}
      {editable && data.proxy !== null && !replacing && (
        <Button size="sm" className="self-start" onClick={() => { setReplacing(true); check.reset(); }}>Заменить прокси</Button>
      )}
      {problem !== null && <p role="alert" className="ui-field__error">{problem}</p>}
    </StepCard>
  );
}

function PinStep({ data, state, suggested }: { data: PageBrowserProfileResponse; state: StepState; suggested: string | null }) {
  const pin = usePinPageBrowserProfile(data.profile.profileId);
  const [ip, setIp] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const status = browserStatusOf(data.profile);
  const stopCode = stopReasonCode(data.profile);
  const { selfTest, stopReason } = data.profile.operator;
  const selfTestFailed = selfTest !== null && !selfTest.ok;
  const value = ip === "" ? (suggested ?? data.profile.pinnedExitIp ?? "") : ip;
  // Pinned again while the login is open too: a browser that stopped on
  // another exit IP starts again with the new pin and checks it itself.
  const editable = state !== "locked" && data.login.state !== "closing";
  return (
    <StepCard title="Выходной IP" state={state} chip={status}>
      <div>
        <p className="login-text">{status.detail}</p>
        {(stopCode !== null || selfTestFailed) && (
          <Disclosure summary="Подробнее">
            {stopCode !== null && <p>Код остановки: <span className="font-mono">{stopCode}</span></p>}
            {selfTestFailed && <p>Проверка при запуске: <span className="font-mono">{selfTest.failed ?? "без кода"}</span></p>}
          </Disclosure>
        )}
        {data.profile.pinnedExitIp !== null && (
          <p className="login-text">Закреплён: <span className="font-mono text-ink">{data.profile.pinnedExitIp}</span></p>
        )}
      </div>
      <div className="space-y-1">
        {editable && (
          <form
            className="flex-row gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setProblem(null);
              pin.mutate(value.trim(), { onError: (error) => setProblem(pageBrowserErrorText(error)), onSuccess: () => setIp("") });
            }}
          >
            <TextInput
              className="font-mono"
              value={value}
              onChange={(event) => setIp(event.target.value)}
              placeholder="203.0.113.7"
              aria-label="Выходной IP"
            />
            <Button type="submit" loading={pin.isPending} disabled={value.trim() === ""}>
              {pin.isPending
                ? "Закрепляем…"
                : data.profile.pinnedExitIp === null ? "Закрепить" : stopReason === "exit_ip_changed" ? "Закрепить и перезапустить" : "Закрепить другой"}
            </Button>
          </form>
        )}
        <p className="ui-field__hint">
          Браузер выйдет в сеть, только если сам увидит через прокси этот IP. Иначе он остановится и ничего не отправит в Fansly.
        </p>
      </div>
      {problem !== null && <p role="alert" className="ui-field__error">{problem}</p>}
    </StepCard>
  );
}

function LoginStep({ data, state, view }: { data: PageBrowserProfileResponse; state: StepState; view: LoginView }) {
  const profileId = data.profile.profileId;
  const start = useStartPageBrowserProfileLogin(profileId);
  const finish = useFinishPageBrowserProfileLogin(profileId);
  const step = usePageBrowserProfileLoginStep(profileId);
  const [problem, setProblem] = useState<string | null>(null);
  const failure = (error: unknown) => setProblem(pageBrowserErrorText(error));
  const startLogin = () => start.mutate(undefined, { onError: failure });
  const finishLogin = () => finish.mutate(undefined, { onError: failure });
  const halted = browserHalted(data.profile);
  let main: ReactNode;
  if (state === "locked") {
    main = <p className="login-text">Сначала прокси и выходной IP.</p>;
  } else if (state === "done") {
    main = (
      <>
        <p className="login-text">Вход выполнен, браузер вернулся к работе. Если Fansly вышел из аккаунта, откройте вход снова.</p>
        <Button className="self-start" disabled={start.isPending} onClick={startLogin}>Открыть вход снова</Button>
      </>
    );
  } else {
    switch (view.kind) {
      case "closed":
        main = (
          <>
            <p className="login-text">Браузер запустится, сам проверит выходной IP и откроет экран входа Fansly. Войдите в аккаунт новой страницы.</p>
            {view.problem !== null && <LoginProblem problem={view.problem ? `Браузер не готов: ${view.problem}.` : "Браузер не готов."} />}
            <Button variant="primary" loading={start.isPending} disabled={view.problem !== null} onClick={startLogin}>
              {start.isPending ? "Открываем…" : "Начать вход"}
            </Button>
          </>
        );
        break;
      case "preparing":
        main = <LoginWait>Браузер запускается: проверяет выходной IP и открывает экран входа Fansly…</LoginWait>;
        break;
      case "unreachable":
        main = <LoginProblem problem={halted
          ? "Браузер стоит и экран входа не открыл: причина и что сделать в шаге «Выходной IP»."
          : "Hub не достучался до браузера. Подождите несколько секунд."} />;
        break;
      case "landing":
        main = <OpenLoginDialog step={step} onAnswer={(answer) => setProblem(stepProblemText(answer))} />;
        break;
      case "form":
        main = <LoginForm view={view} step={step} onAnswer={(answer) => setProblem(stepProblemText(answer))} />;
        break;
      case "success":
        main = (
          <>
            <p className="login-text">Fansly принял вход. Завершите его: браузер вернётся к работе, и Hub проверит аккаунт через него.</p>
            <Button variant="primary" loading={finish.isPending} onClick={finishLogin}>{finish.isPending ? "Завершаем…" : "Завершить вход"}</Button>
          </>
        );
        break;
      case "unknown":
        main = <UnknownScreen screenUrl={data.screenUrl} />;
        break;
      case "closing":
        main = <LoginWait>Останавливаем браузер: профиль остаётся, страница не создаётся.</LoginWait>;
        break;
    }
  }
  const chip = state !== "current" ? undefined : halted ? { label: "Браузер стоит", tone: "danger" as const } : loginChipOf(view);
  return (
    <StepCard title="Вход в Fansly" state={state} chip={chip}>
      {main}
      {data.login.state === "login" && (
        <div className="login-actions step-foot">
          {view.kind !== "unknown" && <BrowserScreenLink href={data.screenUrl} />}
          {view.kind !== "success" && <Button disabled={finish.isPending} onClick={finishLogin}>Закрыть вход</Button>}
        </div>
      )}
      <LoginProblem problem={problem} />
    </StepCard>
  );
}

function AccountStep({ data, state }: { data: PageBrowserProfileResponse; state: StepState }) {
  const profileId = data.profile.profileId;
  const verify = useVerifyPageBrowserProfile(profileId);
  const create = useCreatePageThroughBrowser(profileId);
  const models = useAdminModels();
  const navigate = useNavigate();
  const [modelSlug, setModelSlug] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const identity = data.identity;
  const label = data.profile.name;
  const chosen = modelSlug || models.data?.[0]?.slug || "";
  const modelName = models.data?.find((model) => model.slug === chosen)?.name ?? chosen;
  if (state === "locked") {
    return (
      <StepCard title="Аккаунт и страница" state={state}>
        <p className="login-text">После входа Hub прочитает аккаунт через браузер и создаст страницу.</p>
      </StepCard>
    );
  }
  const account = identity.ok === true ? `@${identity.username ?? "?"}${identity.displayName !== null ? ` (${identity.displayName})` : ""}` : null;
  return (
    <StepCard title="Аккаунт и страница" state={state}>
      {identity.pending ? (
        <LoginWait>Hub читает аккаунт через браузер…</LoginWait>
      ) : identity.ok === true ? (
        <Notice tone="success">
          Аккаунт: {account}
          <Disclosure summary="Подробнее"><p>Номер аккаунта: <span className="font-mono">{identity.accountId}</span></p></Disclosure>
        </Notice>
      ) : identity.ok === false ? (
        <LoginProblem problem={`Проверка не прошла: ${identity.error}`} />
      ) : (
        <p className="login-text">Hub отправит через браузер один запрос: какой это аккаунт, и запишет ответ.</p>
      )}
      <Button
        className="self-start"
        loading={verify.isPending}
        disabled={identity.pending}
        onClick={() => { setProblem(null); verify.mutate(undefined, { onError: (error) => setProblem(pageBrowserErrorText(error)) }); }}
      >
        {verify.isPending ? "Проверяем…" : identity.ok === true ? "Проверить ещё раз" : "Проверить аккаунт"}
      </Button>
      <form
        className="step-foot"
        onSubmit={(event) => {
          event.preventDefault();
          setProblem(null);
          setAskError(null);
          setAsking(true);
        }}
      >
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Модель">
            {(control) => (
              <Select {...control} value={chosen} onChange={(event) => setModelSlug(event.target.value)}>
                {(models.data ?? []).map((model) => <option key={model.slug} value={model.slug}>{model.name}</option>)}
              </Select>
            )}
          </Field>
          <Field label="Название страницы">
            {(control) => <TextInput {...control} className="bg-hover-soft font-mono" value={label} readOnly />}
          </Field>
        </div>
        <Button variant="primary" type="submit" loading={create.isPending} disabled={chosen === "" || identity.ok !== true}>
          {create.isPending ? "Создаём страницу…" : "Создать страницу"}
        </Button>
        <p className="ui-field__hint">
          Hub ещё раз прочитает аккаунт через браузер, создаст страницу, привяжет к ней этот браузер и включит сбор данных: всё одним шагом. Сессия Fansly остаётся только в профиле браузера.
        </p>
      </form>
      <LoginProblem problem={problem} />
      {asking && (
        <Confirm
          title={`Создать страницу ${label}?`}
          message="Hub создаст страницу, привяжет к ней этот браузер и включит сбор данных."
          facts={[
            { label: "Куда", value: `модель ${modelName}, страница ${label}, Fansly` },
            { label: "Что именно", value: account ? `аккаунт ${account}` : "аккаунт этого браузера" },
            { label: "Отменить", value: "Отключить страницу можно в «Модели и страницы», вернуть её из консоли нельзя" },
          ]}
          confirmLabel={`Создать страницу ${label}`}
          pendingLabel="Создаём страницу…"
          tone="primary"
          error={askError}
          isPending={create.isPending}
          onConfirm={() => create.mutate({ modelSlug: chosen, label }, {
            onError: (error) => setAskError(pageBrowserErrorText(error)),
            onSuccess: () => navigate(buildPageRoute(label)),
          })}
          onClose={() => setAsking(false)}
        />
      )}
    </StepCard>
  );
}

function GiveUp({ data, profileId }: { data: PageBrowserProfileResponse; profileId: string }) {
  const close = useClosePageBrowserProfile(profileId);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const stopping = data.login.state === "closing" || close.isPending;
  const name = data.profile.name;
  return (
    <Card title="Если передумали">
      <p className="login-text">Hub остановит браузер. Профиль останется на сервере непривязанным.</p>
      <Button
        variant="danger-outline"
        className="self-start"
        loading={stopping}
        disabled={data.login.state === "off"}
        onClick={() => { setAskError(null); setAsking(true); }}
      >
        {stopping ? "Останавливаем…" : "Отказаться от подключения"}
      </Button>
      <ServerAdminCommand
        text="Чтобы удалить профиль с сервера, выполните на рабочей машине:"
        command={`scripts/deploy-page-browser.sh remove-profile <host> --page ${name}`}
      />
      {asking && (
        <Confirm
          title={`Отказаться от подключения ${name}?`}
          message="Hub остановит браузер. Страница не создаётся, профиль останется на сервере непривязанным."
          facts={[
            { label: "Куда", value: `браузер ${name}, Fansly` },
            { label: "Отменить", value: "Можно: вход можно начать снова" },
          ]}
          confirmLabel="Отказаться от подключения"
          pendingLabel="Останавливаем…"
          tone="primary"
          error={askError}
          isPending={close.isPending}
          onConfirm={() => close.mutate(undefined, {
            onSuccess: () => setAsking(false),
            onError: (error) => setAskError(pageBrowserErrorText(error)),
          })}
          onClose={() => setAsking(false)}
        />
      )}
    </Card>
  );
}

export function PageBrowserOnboardingPage() {
  const { profileId = "" } = useParams<{ profileId: string }>();
  const onboarding = usePageBrowserProfile(profileId);
  // The exit IP the owner's check saw through the proxy: offered for the pin
  // (a preview — the browser checks its own before it opens its exit).
  const [exitIp, setExitIp] = useState<string | null>(null);
  if (onboarding.isPending) {
    return (
      <>
        <PageHeader title="Подключить страницу Fansly" />
        <Skeleton width="60%" />
      </>
    );
  }
  if (onboarding.isError || onboarding.data === undefined) {
    const status = onboarding.error instanceof KernelApiError ? onboarding.error.status : null;
    return (
      <div className="stack">
        <PageHeader title="Подключить страницу Fansly" />
        {status === 404 ? (
          <EmptyState title="Такого браузера нет">Профиль удалён или не создавался.</EmptyState>
        ) : status === 409 ? (
          <EmptyState title="Браузер уже привязан к странице" action={<LinkButton size="sm" to="/settings/pages">К моделям и страницам</LinkButton>}>
            Вход в него открывается с карточки страницы.
          </EmptyState>
        ) : (
          <ErrorState onRetry={onboarding.refetch} />
        )}
      </div>
    );
  }
  const data = onboarding.data;
  const steps = onboardingStepsOf(data);
  const view = profileLoginViewOf(data);
  const live = data.login.state === "login" && view.kind !== "unreachable";

  return (
    <div className="connect-page">
      <PageHeader
        title={`Подключить страницу Fansly · ${data.profile.name}`}
        description="Страница входит в Fansly из своего серверного браузера. Пароль и код проходят через Hub и нигде не сохраняются."
      />
      <ConnectSteps states={[steps.proxy, "done", steps.pin, steps.login, steps.account]} />
      <div className={live ? "connect-grid" : "connect-pending"}>
        {live && <LiveScreenshot urlFor={(tick) => pageBrowserProfileScreenshotUrl(profileId, tick)} />}
        <div className="connect-cards">
          <ProxyStep data={data} state={steps.proxy} onExitIp={setExitIp} />
          <PinStep data={data} state={steps.pin} suggested={exitIp} />
          <LoginStep data={data} state={steps.login} view={view} />
          <AccountStep data={data} state={steps.account} />
          <Disclosure summary="Отказаться от подключения" className="connect-wide connect-cancel">
            <GiveUp data={data} profileId={profileId} />
          </Disclosure>
        </div>
      </div>
    </div>
  );
}
