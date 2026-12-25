import { useState, type ReactNode } from "react";
import { useParams } from "react-router";
import { autostopReasonWords, type PageBrowserLoginResponse } from "@agency_hub_core/contracts";
import { Badge, Button, Card, Confirm, EmptyState, ErrorState, LinkButton, Notice, Skeleton } from "@agency_hub_core/ui";

import {
  pageBrowserScreenshotUrl,
  stoppedByLostLogin,
  useFinishPageBrowserLogin,
  usePageBrowserLogin,
  usePageBrowserLoginStep,
  useStartPageBrowserLogin,
  useTurnPublishingOn,
} from "@/api/pageBrowser";
import { KernelApiError } from "@/api/sdk";
import { decodeRouteSegment } from "@/lib/navigation";
import { BrowserScreenLink, LiveScreenshot, LoginForm, LoginProblem, LoginWait, OpenLoginDialog, UnknownScreen } from "./loginParts.js";
import { pageBrowserErrorText, pageBrowserErrorView, type PageBrowserErrorView } from "./pageBrowserErrors.js";
import { browserProblemDetail, loginChipOf, loginViewOf, stepProblemText, type LoginView } from "./pageBrowserLoginView.js";

// The owner logs a page's server browser in (Project Browser plan §4.8,
// PR 15): the browser's live screenshot, the fields Fansly asks for now, the
// site's error, and the browser's own screen for what the form does not
// know. What is typed goes to the page's browser through Hub and is kept
// nowhere; the fields are cleared once a step was sent.

/**
 * After a login: publishing Hub stopped stays off until the owner turns it on. The button is only for the stop the lost
 * login made, and only once Hub confirmed the account (before that it would stop publishing again); any other reason is
 * said, and looked at where it belongs.
 */
function PublishingAfterLogin({ data, pageLabel }: { data: PageBrowserLoginResponse; pageLabel: string }) {
  const turnOn = useTurnPublishingOn(pageLabel);
  const refused = turnOn.data === "other_reason";
  const { enabled, autostopReason } = data.publishing;
  if (enabled) return turnOn.data === "on" ? <Notice tone="success" role="status">Публикации включены</Notice> : null;
  if (!data.confirmed || (autostopReason === null && !refused)) return null;
  return (
    <Card title="Публикации выключены">
      {refused && <LoginProblem problem="Не включили: публикации остановлены уже по другой причине." />}
      {stoppedByLostLogin(data.publishing) ? (
        <>
          <p className="login-text">Hub выключил их, когда Fansly вышел из аккаунта. Вход вернулся, их можно включить.</p>
          <Button variant="primary" loading={turnOn.isPending} onClick={() => turnOn.mutate()}>
            {turnOn.isPending ? "Включаем…" : "Включить публикации"}
          </Button>
          <LoginProblem problem={turnOn.isError ? pageBrowserErrorView(turnOn.error) : null} />
        </>
      ) : autostopReason !== null && <p className="login-text">{autostopReasonWords(autostopReason)}.</p>}
    </Card>
  );
}

function LoginSide({ data, view, pageLabel }: { data: PageBrowserLoginResponse; view: LoginView; pageLabel: string }) {
  const start = useStartPageBrowserLogin(pageLabel);
  const finish = useFinishPageBrowserLogin(pageLabel);
  const step = usePageBrowserLoginStep(pageLabel);
  const [problem, setProblem] = useState<PageBrowserErrorView | string | null>(null);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const finishLogin = () => finish.mutate(undefined, { onError: (error) => setProblem(pageBrowserErrorView(error)) });
  const chip = loginChipOf(view);
  let main: ReactNode;
  switch (view.kind) {
    case "closed":
      main = (
        <>
          <p className="login-text">
            Браузер страницы работает сам. Начните вход, если Fansly вышел из аккаунта или страницу подключают заново. На время входа страница встанет на паузу.
          </p>
          {view.problem !== null && (
            <LoginProblem problem={{
              text: view.problem ? `Браузер страницы не готов: ${view.problem}.` : "Браузер страницы не готов.",
              detail: browserProblemDetail(data.browser.problem),
            }} />
          )}
          <Button
            variant="primary"
            loading={start.isPending}
            disabled={view.problem !== null}
            onClick={() => { setAskError(null); setAsking(true); }}
          >
            {start.isPending ? "Открываем…" : "Начать вход"}
          </Button>
        </>
      );
      break;
    case "preparing":
      main = <LoginWait>Страница на паузе. Браузер открывает экран входа Fansly…</LoginWait>;
      break;
    case "unreachable":
      main = <LoginProblem problem="Hub не достучался до браузера страницы. Подождите несколько секунд или завершите вход." />;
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
          <p className="login-text">
            Fansly принял вход. Завершите его: Hub проверит аккаунт, сессию и выходной IP и только потом вернёт странице работу.
          </p>
          <Button variant="primary" loading={finish.isPending} onClick={finishLogin}>{finish.isPending ? "Завершаем…" : "Завершить вход"}</Button>
        </>
      );
      break;
    case "unknown":
      main = <UnknownScreen screenUrl={data.screenUrl} />;
      break;
    case "closing":
      main = <LoginWait>Браузер выходит из режима входа, Hub снимает паузу.</LoginWait>;
      break;
  }
  return (
    <div className="connect-column">
      <PublishingAfterLogin data={data} pageLabel={pageLabel} />
      <Card title="Вход в Fansly" actions={<Badge tone={chip.tone}>{chip.label}</Badge>}>
        {main}
        <LoginProblem problem={problem} />
      </Card>
      {view.kind !== "closed" && view.kind !== "closing" && (
        <Card title="Если что-то пошло не так">
          <div className="login-actions">
            {view.kind !== "unknown" && <BrowserScreenLink href={data.screenUrl} />}
            {view.kind !== "success" && (
              <Button loading={finish.isPending} onClick={finishLogin}>{finish.isPending ? "Завершаем…" : "Завершить вход без входа"}</Button>
            )}
            <p className="ui-field__hint">Пока вход открыт, страница стоит на паузе.</p>
          </div>
        </Card>
      )}
      {asking && (
        <Confirm
          title={`Начать вход на ${pageLabel}?`}
          message="Страница встанет на паузу: сбор данных остановится, пока вход открыт."
          facts={[
            { label: "Куда", value: `${pageLabel}, Fansly` },
            { label: "Отменить", value: "Можно: «Завершить вход без входа» снимет паузу" },
          ]}
          confirmLabel="Начать вход"
          pendingLabel="Открываем…"
          tone="primary"
          error={askError}
          isPending={start.isPending}
          onConfirm={() => start.mutate(undefined, {
            onSuccess: () => setAsking(false),
            onError: (error) => setAskError(pageBrowserErrorText(error)),
          })}
          onClose={() => setAsking(false)}
        />
      )}
    </div>
  );
}

export function PageBrowserLoginPage() {
  const { pageLabel: raw = "" } = useParams<{ pageLabel: string }>();
  const pageLabel = decodeRouteSegment(raw);
  const login = usePageBrowserLogin(pageLabel);
  if (login.isPending) {
    return (
      <div className="connect-page login-grid">
        <Card title="Экран браузера"><div className="login-screen"><Skeleton height="100%" /></div></Card>
        <Card title="Вход в Fansly"><Skeleton width="80%" /></Card>
      </div>
    );
  }
  if (login.isError || login.data === undefined) {
    const notFound = login.error instanceof KernelApiError && login.error.status === 404;
    return (
      <div className="stack">
        {notFound
          ? <EmptyState title="Такой страницы нет" action={<LinkButton size="sm" to="/">На главную</LinkButton>}>Её нет среди доступных вам.</EmptyState>
          : <ErrorState onRetry={login.refetch} />}
      </div>
    );
  }
  const { data } = login;
  const view = loginViewOf(data);
  const live = data.login.state === "wanted" && view.kind !== "unreachable";
  return (
    <div className={live ? "connect-page login-grid" : "connect-page login-closed"}>
      {live && <LiveScreenshot urlFor={(tick) => pageBrowserScreenshotUrl(pageLabel, tick)} />}
      <LoginSide data={data} view={view} pageLabel={pageLabel} />
      {!live && (
        <aside className="login-explanation">
          <h2 className="ui-card__title">Как проходит вход</h2>
          <p>Hub откроет экран браузера этой страницы с её устройства и IP. На время входа сбор данных приостановится.</p>
          <p>Пароль и код не сохраняются.</p>
        </aside>
      )}
    </div>
  );
}
