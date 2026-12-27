import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { MonitorSmartphone } from "@agency_hub_core/ui/icons";
import type { PageBrowserLoginStepResponse } from "@agency_hub_core/contracts";
import { Button, Card, Disclosure, Field, Notice, Spinner, TextInput } from "@agency_hub_core/ui";

import type { PageBrowserLoginStep } from "@/api/pageBrowser";
import type { PageBrowserErrorView } from "./pageBrowserErrors.js";
import { wantsCode, wantsEmailCode, type LoginView } from "./pageBrowserLoginView.js";

// The parts of the login form of a server browser (Project Browser PR 15),
// shared by a page's login and a new page's onboarding (PR 16): the live
// screenshot, what went wrong, the form of the fields Fansly asks for. What
// is typed goes through `send` only and is cleared at once.

interface LoginStep {
  pending: boolean;
  send: (step: PageBrowserLoginStep) => Promise<PageBrowserLoginStepResponse>;
}

const UNREACHABLE: PageBrowserLoginStepResponse = { screen: null, refused: null, unreachable: true };

/** The browser as it shows now: a new screenshot each second while the page
 *  is visible, the last one kept on screen meanwhile. */
export function LiveScreenshot({ urlFor }: { urlFor: (tick: number) => string }) {
  const [tick, setTick] = useState(0);
  const [shown, setShown] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const next = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (document.visibilityState === "visible") setTick((value) => value + 1);
      else next();
    }, 1_000);
  };
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);
  const url = urlFor(tick);
  return (
    <Card title="Экран браузера" actions={<span className="text-14 text-ink-2">обновляется раз в секунду</span>}>
      <div className="login-screen">
        {shown !== null && <img src={shown} alt="Экран серверного браузера" />}
        {/* The next screenshot loads unseen and replaces the shown one. */}
        <img
          key={url}
          src={url}
          alt=""
          hidden
          onLoad={() => {
            setShown(url);
            setFailed(false);
            next();
          }}
          onError={() => {
            setFailed(true);
            next();
          }}
        />
        {shown === null && (
          <div className="login-screen-empty">
            <MonitorSmartphone size={28} aria-hidden />
            {failed ? "Снимка пока нет: браузер ещё не открыл экран входа." : "Загружаем снимок…"}
          </div>
        )}
      </div>
    </Card>
  );
}

export function LoginProblem({ problem }: { problem: PageBrowserErrorView | string | null }) {
  if (problem === null) return null;
  const view = typeof problem === "string" ? { text: problem, detail: null } : problem;
  return (
    <div className="login-problem" role="alert">
      <p>{view.text}</p>
      {view.detail && <Disclosure summary="Подробнее"><p>{view.detail}</p></Disclosure>}
    </div>
  );
}

/** The browser is at work: what it does, and nothing to press. */
export function LoginWait({ children }: { children: ReactNode }) {
  return <p role="status" className="login-text flex gap-2"><Spinner /> {children}</p>;
}

export function BrowserScreenLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="ui-btn">
      <ExternalLink size={16} aria-hidden /> Открыть экран браузера
    </a>
  );
}

/** The fields Fansly asks for now: login and password, or the code — the
 *  2FA code, or the one Fansly e-mailed for a login from a new device. Each
 *  step goes through `send` (straight to the API, never a query cache); the
 *  password and the code leave the form at once. */
export function LoginForm({ view, step: { pending, send }, onAnswer }: {
  view: Extract<LoginView, { kind: "form" }>;
  step: LoginStep;
  onAnswer: (answer: PageBrowserLoginStepResponse) => void;
}) {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const codeStep = wantsCode(view);
  const emailCode = wantsEmailCode(view);
  const handle = (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const next: PageBrowserLoginStep = codeStep ? { kind: "code", code: code.trim() } : { kind: "submit", login: login.trim(), password };
    // The password and the code leave the form at once: the step carries
    // them to the API, and nothing keeps them after it (no query cache).
    setPassword("");
    setCode("");
    send(next).then(onAnswer, () => onAnswer(UNREACHABLE));
  };
  return (
    <form onSubmit={handle} aria-busy={pending} autoComplete="off">
      {view.siteError !== null && <Notice tone="danger" role="alert">Fansly: {view.siteError}</Notice>}
      {emailCode && (
        // A login from a new device (owner decision 2026-10-15): Fansly sent
        // a code to the account's e-mail; the browser types it in as a 2FA code.
        <p className="login-text">
          Fansly видит вход с нового устройства и отправил код на почту аккаунта. Найдите письмо от Fansly (проверьте и «Спам») и введите код сюда.
        </p>
      )}
      {codeStep ? (
        <Field label={emailCode ? "Код из письма" : "Код из приложения (2FA)"}>
          {(control) => (
            <TextInput
              {...control}
              className="tracking-[0.1em]"
              inputMode="numeric"
              autoComplete="one-time-code"
              spellCheck={false}
              value={code}
              disabled={pending}
              onChange={(event) => setCode(event.target.value)}
              placeholder={emailCode ? "Код из письма Fansly" : "Код из приложения"}
              required
              maxLength={32}
            />
          )}
        </Field>
      ) : (
        <>
          <Field label="Логин или e-mail Fansly">
            {(control) => (
              <TextInput
                {...control}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={login}
                disabled={pending}
                onChange={(event) => setLogin(event.target.value)}
                placeholder="имя пользователя или почта"
                required
                maxLength={320}
              />
            )}
          </Field>
          <Field label="Пароль">
            {(control) => (
              <TextInput
                {...control}
                type="password"
                autoComplete="new-password"
                value={password}
                disabled={pending}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="Можно вставить из менеджера паролей"
                required
                maxLength={1024}
              />
            )}
          </Field>
        </>
      )}
      <Button
        variant="primary"
        type="submit"
        loading={pending}
        disabled={codeStep ? code.trim() === "" : login.trim() === "" || password === ""}
      >
        {pending ? "Передаём в браузер…" : codeStep ? "Подтвердить код" : "Войти"}
      </Button>
      <p className="ui-field__hint">
        Браузер сам вставит {codeStep ? "код" : "логин и пароль"} в форму Fansly и нажмёт кнопку. Hub {codeStep ? "его" : "их"} не сохраняет.
      </p>
    </form>
  );
}

/** The site is on its landing page: opening the modal is its own step. */
export function OpenLoginDialog({ step: { pending, send }, onAnswer }: {
  step: LoginStep;
  onAnswer: (answer: PageBrowserLoginStepResponse) => void;
}) {
  return (
    <>
      <p className="login-text">Fansly открыт, окно входа ещё закрыто. Сначала откройте его, затем появятся поля логина и пароля.</p>
      <Button variant="primary" loading={pending} onClick={() => void send({ kind: "open" }).then(onAnswer, () => onAnswer(UNREACHABLE))}>
        {pending ? "Открываем…" : "Открыть окно входа"}
      </Button>
    </>
  );
}

/** A screen the form does not know: the owner passes it in the browser itself. */
export function UnknownScreen({ screenUrl }: { screenUrl: string }) {
  return (
    <>
      <p className="login-text">Браузер показывает экран, которого форма не знает: капча, проверка Fansly, новое соглашение или изменённая форма. Ничего не нажато.</p>
      <p className="login-text">Откройте экран браузера и пройдите его сами: пароль экрана Hub подставит сам. Потом вернитесь сюда.</p>
      <BrowserScreenLink href={screenUrl} />
    </>
  );
}
