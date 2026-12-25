import { useCallback, useState } from "react";
import type { PageBrowserEnvBody, PageBrowserProxyCheckBody, PageBrowserProxyCheckResponse } from "@agency_hub_core/contracts";
import type { PastedProxyOrder } from "@agency_hub_core/shared";
import { Button, Field, KeyValue, Notice, Textarea, TextInput } from "@agency_hub_core/ui";

import { checkPageBrowserProxy } from "@/api/pageBrowserDrafts";
import { pageBrowserErrorText } from "./pageBrowserErrors.js";
import { checkViewOf, envLine, maskedRows, proxyPreviewOf, type EnvFields } from "./proxyEntryView.js";

// The parts of the one proxy field of a page's server browser (Project
// Browser, owner decision 2026-10-15), shared by the draft page and a new
// page's onboarding: the field with what Hub reads in it, the owner's check
// and its answer, the environment's fields. The pasted text lives in the
// field's state only; a check of it goes straight to the API.

/** One field for the whole proxy, and what Hub reads in it. */
export function ProxyPasteField({ label, text, onText, order, onOrder, disabled }: {
  label: string;
  text: string;
  onText: (text: string) => void;
  order: PastedProxyOrder | null;
  onOrder: (order: PastedProxyOrder | null) => void;
  disabled: boolean;
}) {
  const preview = proxyPreviewOf(text, order);
  const ambiguous = proxyPreviewOf(text, null);
  return (
    <>
      <Field
        label={label}
        hint="Вставьте прокси целиком, как её дал поставщик: Hub сам разберёт адрес, порт, логин и пароль."
        error={preview.kind === "invalid" ? preview.reason : undefined}
      >
        {(control) => (
          <Textarea
            {...control}
            className="font-mono"
            value={text}
            onChange={(event) => { onText(event.target.value); onOrder(null); }}
            rows={2}
            placeholder="host:port:login:password или login:password@host:port"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            disabled={disabled}
          />
        )}
      </Field>
      {ambiguous.kind === "ambiguous" && (
        <Notice tone="warning">
          <fieldset className="connect-radios flex-col gap-1 text-14">
            <legend>Строку можно прочитать двумя способами: как правильно?</legend>
            {ambiguous.options.map((option) => (
              <label key={option.order}>
                <input type="radio" name="proxy-order" checked={order === option.order} onChange={() => onOrder(option.order)} />
                <span className="font-mono">{option.label}</span>
              </label>
            ))}
          </fieldset>
        </Notice>
      )}
      {preview.kind === "parsed" && (
        <div className="connect-parsed">
          <KeyValue items={maskedRows(preview.masked)} />
          {preview.problem !== null && <p className="ui-field__error">{preview.problem}</p>}
        </div>
      )}
    </>
  );
}

/** The owner's check: one at a time; its answer, or why it was not made. */
export function useProxyCheck() {
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<PageBrowserProxyCheckResponse | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const run = useCallback(async (source: PageBrowserProxyCheckBody["source"]) => {
    setPending(true);
    setFailure(null);
    setResult(null);
    try {
      const answer = await checkPageBrowserProxy(source);
      setResult(answer);
      return answer;
    } catch (error) {
      setFailure(pageBrowserErrorText(error));
      return null;
    } finally {
      setPending(false);
    }
  }, []);
  const reset = useCallback(() => {
    setResult(null);
    setFailure(null);
  }, []);
  return { pending, result, failure, run, reset };
}

/** «Проверить прокси» and what it found. */
export function ProxyCheckPanel({ check, onCheck, disabled, onUseAsSocks5 }: {
  check: ReturnType<typeof useProxyCheck>;
  onCheck: () => void;
  disabled: boolean;
  onUseAsSocks5: (() => void) | undefined;
}) {
  return (
    <>
      <div className="connect-actions">
        <Button loading={check.pending} disabled={disabled} onClick={onCheck}>
          {check.pending ? "Проверяем… до 30 с" : "Проверить прокси"}
        </Button>
        <span className="ui-field__hint">Hub подключится через прокси и узнает её выходной IP. Fansly при этом не открывается.</span>
      </div>
      {check.failure !== null && <p role="alert" className="ui-field__error">{check.failure}</p>}
      {check.result !== null && <ProxyCheckResult result={check.result} onUseAsSocks5={onUseAsSocks5} />}
    </>
  );
}

function ProxyCheckResult({ result, onUseAsSocks5 }: { result: PageBrowserProxyCheckResponse; onUseAsSocks5: (() => void) | undefined }) {
  const view = checkViewOf(result);
  return (
    <Notice tone={view.tone} title={view.title} role="status" className="connect-result">
      {view.reason !== null && <p>{view.reason}</p>}
      {view.rows.length > 0 && <KeyValue items={view.rows} />}
      {view.offerSocks5 && onUseAsSocks5 !== undefined && <Button size="sm" onClick={onUseAsSocks5}>Использовать как SOCKS5</Button>}
      {result.exit !== null && <p>IP проверки предварительный: браузер сам проверит свой выходной IP перед тем, как выйти в сеть.</p>}
    </Notice>
  );
}

/** The environment's fields, with the proposal from the proxy's exit. */
export function EnvForm({ fields, onFields, proposal, onTake, problem }: {
  fields: EnvFields;
  onFields: (fields: EnvFields) => void;
  proposal: PageBrowserEnvBody | null;
  /** Put the proposal into the fields (shown while they differ from it). */
  onTake: (() => void) | undefined;
  problem: string | null;
}) {
  const field = (key: keyof EnvFields, label: string, placeholder: string, inputMode?: "decimal") => (
    <Field label={label}>
      {(control) => (
        <TextInput
          {...control}
          value={fields[key]}
          placeholder={placeholder}
          inputMode={inputMode}
          spellCheck={false}
          onChange={(event) => onFields({ ...fields, [key]: event.target.value })}
        />
      )}
    </Field>
  );
  return (
    <>
      {proposal !== null && (
        <Notice action={onTake && <Button size="sm" onClick={onTake}>Подставить</Button>}>По выходу прокси: {envLine(proposal)}</Notice>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        {field("timeZone", "Часовой пояс", "Europe/Berlin")}
        {field("languages", "Языки, по порядку", "de-DE, de, en-US, en")}
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        {field("latitude", "Широта", "52.52", "decimal")}
        {field("longitude", "Долгота", "13.405", "decimal")}
        {field("accuracyM", "Точность, м", "1000", "decimal")}
      </div>
      {problem !== null && <p role="alert" className="ui-field__error">{problem}</p>}
      <p className="ui-field__hint">Часовой пояс, языки и геопозиция браузера должны совпадать с местом выхода прокси: Hub предложит их после проверки прокси, а браузер сверит при каждом запуске.</p>
    </>
  );
}
