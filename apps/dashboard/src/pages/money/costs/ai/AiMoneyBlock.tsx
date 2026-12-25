import { isHubBeta } from "@/lib/hubEdition";
import { Stat, StatGrid } from "@/components/ui/StatGrid";
import { Fragment, useState } from "react";
import { ChevronDown, ChevronRight, Wallet } from "lucide-react";
import type { AdminAiAccount, AdminVoiceAccountResponse } from "@agency_hub_core/contracts";
import { useAdminAiAccounts, useAdminUpdateAiAccount, useAdminVoiceAccount } from "@/api/adminAiAccounts";
import { ConfirmModal } from "@/components/shared/ConfirmModal";
import { QueryNotice } from "@/components/shared/QueryNotice";
import { NoAnswerPanel } from "@/components/shared/StatusPanel";
import { TableSkeleton } from "@/components/shared/TableSkeleton";
import { Disclosure } from "@/components/ui/Disclosure";
import { KeyValue } from "@/components/ui/KeyValue";
import { Notice } from "@/components/ui/Notice";
import { RowMenu } from "@/components/ui/RowMenu";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { formatAiUsd, formatCount, formatDate, formatDateTime, formatTimeOfDay } from "@/lib/format";
import { AI_ACCOUNT_STATUS, VOICE_STATUS } from "@/lib/statusWords";
import { isUnknownOutcome, UNKNOWN_OUTCOME } from "@/pages/settings/settingsFeedback";
import { callsWord, daysLeftLabel } from "./aiShared.js";

const working = (account: AdminAiAccount) => account.enabled && account.configured && account.status === "active";
/** In the pool's forecast (ai-provider-accounts-report.ts): an exhausted account's $0 is a known balance. */
const inPool = (account: AdminAiAccount) => account.enabled && account.configured && account.status !== "invalid";

function accountStatus(account: AdminAiAccount) {
  if (!account.configured) return AI_ACCOUNT_STATUS.missing!;
  if (!account.enabled) return AI_ACCOUNT_STATUS.disabled!;
  if (account.status === "exhausted") return AI_ACCOUNT_STATUS.exhausted!;
  if (account.status === "invalid") return AI_ACCOUNT_STATUS.invalid!;
  return account.serving ? AI_ACCOUNT_STATUS.serving! : AI_ACCOUNT_STATUS.queued!;
}

/** A refusal leaves the value as it was; without an answer nobody knows, and the screen says so. */
function SaveFailure({ cause }: { cause: unknown }) {
  return <>{isUnknownOutcome(cause) ? `${UNKNOWN_OUTCOME} Обновите экран и проверьте.` : "Не удалось сохранить: Hub отказал. Значение прежнее."}</>;
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

type EditMode = "reading" | "topup";

/** The balance of an account and its form, in the row's own cell. */
function BalanceCell({ account, busy, editing, onEdit, onCancel, onSave }: {
  account: AdminAiAccount;
  busy: boolean;
  /** reading: the console balance; topup: money just put in. */
  editing: EditMode | null;
  onEdit: () => void;
  onCancel: () => void;
  onSave: (microUsd: number) => void;
}) {
  const [draft, setDraft] = useState(() => (
    editing === "reading" && account.balance && !account.balance.unknownTopUp ? String(account.balance.estimatedMicroUsd / 1_000_000) : ""
  ));
  if (editing) {
    // The same check and conversion as before the move: logic of the write, not of the look.
    const parsed = Number(draft.replace(",", ".").replace(/[$\s]/g, ""));
    const valid = draft.trim() !== "" && Number.isFinite(parsed) && (editing === "topup" ? parsed > 0 : parsed >= 0);
    return (
      <form
        className="ai-balance-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          onSave(Math.round(parsed * 1_000_000));
        }}
      >
        <span className="ai-balance-label">
          {editing === "topup" ? `Сколько положили на ${account.label}` : `Остаток ${account.label} из консоли Anthropic`}
        </span>
        <span className="flex items-center justify-end gap-2">
          <span className="text-text-secondary">$</span>
          <input
            className="input w-28 text-right"
            inputMode="decimal"
            autoFocus
            aria-label={editing === "topup"
              ? `Сколько положили на счёт ${account.label}, долларов`
              : `Остаток счёта ${account.label} в консоли Anthropic, долларов`}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" className="btn btn-sm btn-primary" disabled={!valid || busy}>Сохранить</button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>Отмена</button>
        </span>
      </form>
    );
  }
  if (!account.balance) {
    return <button type="button" className="btn btn-sm" onClick={onEdit} disabled={busy}>Указать остаток</button>;
  }
  const { balance } = account;
  if (balance.unknownTopUp) {
    return (
      <div className="text-right">
        <button type="button" className="btn btn-sm" onClick={onEdit} disabled={busy}>Указать остаток</button>
        <div className="ai-sub ai-warn">снова работает, сколько положили — неизвестно</div>
      </div>
    );
  }
  return (
    <div className="text-right">
      <button type="button" className="ai-balance" title="Уточнить: введите остаток из консоли Anthropic" onClick={onEdit} disabled={busy}>
        ≈ {formatAiUsd(balance.estimatedMicroUsd)}
      </button>
      <div className={`ai-sub${balance.low ? " ai-warn" : ""}`}>
        {balance.estimatedMicroUsd === 0
          ? "по расчёту потрачен"
          : balance.daysLeft !== null && `хватит на ${daysLeftLabel(balance.daysLeft)}`}
        {balance.estimatedMicroUsd > 0 && balance.runsOutAt && `, до ${formatDateTime(balance.runsOutAt)}`}
      </div>
    </div>
  );
}

type Voice = AdminVoiceAccountResponse;
const VOICE_HINT: Readonly<Record<string, string>> = {
  healthy: "Ключ принят, подписка активна, символов хватает",
  characters_low: "Осталось меньше порога: пополните аккаунт или дождитесь сброса",
  characters_out: "Осталось меньше, чем нужно на одно голосовое: голосовые не создаются",
  subscription_inactive: "Продлите или оплатите подписку в ElevenLabs",
  key_rejected: "ElevenLabs не принимает ключ: замените его на сервере и перезапустите Hub",
  unreadable: "У ключа нет права читать аккаунт: Hub не видит символы и подписку",
  check_failed: "Сеть или ElevenLabs не ответили. Это не проблема аккаунта: Hub проверит снова через полчаса",
};

/** «Голосовые (ElevenLabs)»: the last line of the sheet, what the 30-minute check saw. */
function VoiceLine() {
  const query = useAdminVoiceAccount();
  const data: Voice | undefined = query.data;
  let content;
  if (!data) {
    content = query.isError
      ? <span className="text-text-secondary">Голосовые: Hub не ответил. <button type="button" className="link" onClick={() => void query.refetch()}>Повторить</button></span>
      : <span className="text-text-secondary">Проверяем…</span>;
  } else if (!data.configured) {
    content = <span className="text-text-secondary">Голосовые не настроены на сервере.</span>;
  } else if (!data.check) {
    content = (
      <span className="text-text-secondary">
        {data.enabled ? "Аккаунт ещё не проверялся: первая проверка в течение получаса." : "Голосовые выключены: Hub не проверяет аккаунт."}
      </span>
    );
  } else {
    const check = data.check;
    const left = check.charactersUsed !== null && check.charactersLimit !== null ? Math.max(0, check.charactersLimit - check.charactersUsed) : null;
    const word = VOICE_STATUS[check.state];
    const subscription = check.subscriptionStatus === null ? null : check.subscriptionStatus === "active" ? "активна" : check.subscriptionStatus;
    content = (
      <div className="min-w-0">
        <div className="ai-voice-main">
          {word && <StatusBadge status={word} title={VOICE_HINT[check.state]} />}
          {left !== null && <span>Осталось {formatCount(left)} символов из {formatCount(check.charactersLimit)}</span>}
          {check.nextResetAt && <span className="text-text-secondary">Сброс {formatDateTime(check.nextResetAt)}</span>}
        </div>
        <p className="ai-sub">
          {!data.enabled && "Голосовые выключены: Hub не проверяет аккаунт. Ниже последнее, что он видел. "}
          {check.tier !== null && `Тариф ${check.tier}`}
          {subscription !== null && `${check.tier !== null ? ", подписка" : "Подписка"} ${subscription}. `}
          {check.charactersUsed !== null && `Использовано ${formatCount(check.charactersUsed)}. `}
          {check.lowThresholdChars !== null && `Напишем в Telegram, когда останется меньше ${formatCount(check.lowThresholdChars)}. `}
          Проверено {formatDateTime(check.checkedAt)}
          {check.readAt !== null && check.readAt !== check.checkedAt && `, данные от ${formatDateTime(check.readAt)}`}.
        </p>
      </div>
    );
  }
  return (
    <div className="ai-voice">
      <span className="ai-voice-title">Голосовые (ElevenLabs)</span>
      {content}
    </div>
  );
}

/** «Деньги на ИИ»: what is left, how long it lasts, which account is spent; the queue's writes. */
export function AiMoneyBlock() {
  const { data, isLoading, isError, dataUpdatedAt, refetch } = useAdminAiAccounts();
  const update = useAdminUpdateAiAccount();
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState<{ id: number; mode: EditMode } | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [disabling, setDisabling] = useState<AdminAiAccount | null>(null);
  const [disableError, setDisableError] = useState<unknown>(null);

  // The write as it was: the target is the row's account, the body unchanged.
  const change = (accountId: number, body: Parameters<typeof update.mutate>[0]["body"], after?: () => void) => {
    setError(null);
    update.mutate({ accountId, body }, {
      onSuccess: () => after?.(),
      onError: setError,
    });
  };

  let content;
  if (isLoading) {
    content = <TableSkeleton rows={3} columns={6} />;
  } else if (!data) {
    content = <div className="card-body"><NoAnswerPanel retry={refetch} /></div>;
  } else if (data.accounts.length === 0) {
    content = (
      <div className="card-body space-y-3">
        <p className="text-text-secondary">Ключи Anthropic не заданы на сервере.</p>
        <Disclosure label="Подробнее"><p>Hub читает ключи из переменных ANTHROPIC_API_KEYS или ANTHROPIC_API_KEY.</p></Disclosure>
      </div>
    );
  } else {
    const accounts = data.accounts;
    const { forecast } = data;
    const burn = data.dailyBurnMicroUsd;
    const known = accounts.some((account) => inPool(account) && account.balance && !account.balance.unknownTopUp);
    const days = forecast.runsOutAt ? Math.max(0, (Date.parse(forecast.runsOutAt) - Date.parse(data.generatedAt)) / 86_400_000) : null;
    const missing = forecast.missing.length > 0 ? `Без ${forecast.missing.join(", ")}: остаток неизвестен, укажите его в строке счёта` : null;
    content = (
      <>
        {isHubBeta ? (
          <>
            <summary className="ai-wallet-summary">
              <span className="hub-glyph"><Wallet size={19} aria-hidden /></span>
              <span className="ai-account-label">
                <span className="card-title">Счета ИИ <span className="hub-count">{accounts.length}</span></span>
                <small>{accounts.find((account) => account.serving)?.label ?? "Нет активного счёта"}</small>
              </span>
              <span><small>{isError ? `Остаток на ${formatTimeOfDay(dataUpdatedAt)}` : "Остаток сейчас"}</small><b>{known ? `≈ ${formatAiUsd(forecast.leftMicroUsd)}` : "Неизвестен"}</b></span>
              <span><small>В день</small><b>{formatAiUsd(burn)}</b></span>
              <span className={forecast.low || forecast.gap ? "ai-warn" : undefined}>
                <small>Хватит на</small><b>{known && days !== null ? daysLeftLabel(days) : "Нет прогноза"}</b>
              </span>
              <ChevronDown size={18} aria-hidden />
            </summary>
            <div className="card-body ai-account-note">
              <p>Hub переходит к следующему счёту, когда на текущем заканчиваются деньги. Остаток рассчитан по кредитам, пополнениям и расходам. Средний расход учитывает от 6 часов до 3 дней.</p>
              {missing && <p className="ai-warn">{missing}</p>}
              {burn === 0 ? <p>За 3 дня трат не было.</p> : known && forecast.runsOutAt && (
                <p>
                  По прогнозу денег хватит до {formatDateTime(forecast.runsOutAt)}.
                  {forecast.gap
                    ? <span className="ai-warn"> До кредита {forecast.gap.label} (~{formatDate(forecast.gap.untilAt)}) не хватит ≈ {formatAiUsd(forecast.gap.shortfallMicroUsd)}.</span>
                    : forecast.nextCredit && <> Учтён следующий кредит {forecast.nextCredit.label} около {formatDate(forecast.nextCredit.expectedAt)} (+{formatAiUsd(forecast.nextCredit.microUsd)}).</>}
                </p>
              )}
              <p>Пополнение можно отметить в меню счёта. Hub предупредит в Telegram, когда деньги будут заканчиваться.</p>
            </div>
          </>
        ) : (
          <div className="card-body pb-0">
            <StatGrid className="ai-strip">
              <Stat
                label="Осталось на счетах"
                value={known ? `≈ ${formatAiUsd(forecast.leftMicroUsd)}` : "—"}
                meta={missing ?? "Считает Hub: ноль при отказе Anthropic, плюс кредиты и докупки, минус траты"}
              />
              <Stat
                label="Хватит на"
                value={known && days !== null ? daysLeftLabel(days) : "—"}
                meta={burn === 0
                  ? "За 3 дня трат не было"
                  : !known || !forecast.runsOutAt
                    ? "Остаток не известен"
                    : (
                      <>
                        <span className={forecast.low || forecast.gap ? "ai-warn" : undefined}>до {formatDateTime(forecast.runsOutAt)}</span>
                        {forecast.gap
                          ? <span className="ai-warn">. Кредит {forecast.gap.label} придёт ~{formatDate(forecast.gap.untilAt)}: чтобы дотянуть, докупите ≈ {formatAiUsd(forecast.gap.shortfallMicroUsd)}</span>
                          : forecast.nextCredit && <>, с кредитами (следующий: {forecast.nextCredit.label} ~{formatDate(forecast.nextCredit.expectedAt)}, +{formatAiUsd(forecast.nextCredit.microUsd)})</>}
                      </>
                    )}
              />
              <Stat label="Уходит в день" value={formatAiUsd(burn)} meta="Темп текущей серии (6 ч – 3 дня), все счета" />
            </StatGrid>
          </div>
        )}
        {error !== null && (
          <div className="card-body pb-0">
            <Notice tone="warning" role="alert" detail={<Disclosure label="Подробнее"><p>{errorText(error)}</p></Disclosure>}>
              <SaveFailure cause={error} />
            </Notice>
          </div>
        )}
        <div className="table-wrap mt-4">
          <table className="data-table hub-records" aria-label="Счета Anthropic">
            <thead>
              <tr>
                <th scope="col">Счёт</th>
                <th scope="col" className="num">За сутки</th>
                <th scope="col" className="num">За 7 дней</th>
                <th scope="col" className="num">За 30 дней</th>
                <th scope="col" className="num">Остаток</th>
                <th scope="col"><span className="sr-only">Действия</span></th>
              </tr>
            </thead>
            <tbody>
              {accounts.map((account, index) => {
                const expanded = open === account.id;
                const balance = account.balance;
                return (
                  <Fragment key={account.id}>
                    <tr className={account.enabled && account.configured ? undefined : "ai-muted-row"}>
                      <td>
                        <div className="ai-account">
                          <button
                            type="button"
                            className="home-expander"
                            aria-expanded={expanded}
                            aria-label={`${expanded ? "Свернуть" : "Раскрыть"} счёт ${account.label}`}
                            onClick={() => setOpen(expanded ? null : account.id)}
                          >
                            <ChevronRight size={16} aria-hidden="true" />
                          </button>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium">{account.label}</span>
                              <StatusBadge status={accountStatus(account)} />
                            </div>
                            {account.keyHint && <div className="ai-sub">ключ …{account.keyHint}</div>}
                          </div>
                        </div>
                      </td>
                      <td data-field="За сутки" className="num">
                        {formatAiUsd(account.spent.last24hMicroUsd)}
                        <div className="ai-sub">{callsWord(account.requests.last24h)}</div>
                      </td>
                      <td data-field="За 7 дней" className="num">{formatAiUsd(account.spent.last7dMicroUsd)}</td>
                      <td data-field="За 30 дней" className="num">{formatAiUsd(account.spent.last30dMicroUsd)}</td>
                      <td data-field="Остаток" className="num">
                        <BalanceCell
                          key={`${account.id}-${editing?.id === account.id ? editing.mode : "view"}`}
                          account={account}
                          busy={update.isPending}
                          editing={editing?.id === account.id ? editing.mode : null}
                          onEdit={() => setEditing({ id: account.id, mode: "reading" })}
                          onCancel={() => setEditing(null)}
                          onSave={(microUsd) => change(
                            account.id,
                            editing?.mode === "topup" ? { topUpMicroUsd: microUsd } : { balanceMicroUsd: microUsd },
                            () => setEditing(null),
                          )}
                        />
                      </td>
                      <td data-cell="action" className="num">
                        <RowMenu
                          label={`Действия со счётом ${account.label}`}
                          items={[
                            { label: "Поднять в очереди", disabled: index === 0 || update.isPending, onSelect: () => change(account.id, { move: "up" }) },
                            { label: "Опустить в очереди", disabled: index === accounts.length - 1 || update.isPending, onSelect: () => change(account.id, { move: "down" }) },
                            { label: "Положил деньги…", disabled: update.isPending || !balance, hint: balance ? undefined : "Сначала укажите остаток", onSelect: () => setEditing({ id: account.id, mode: "topup" }) },
                            { label: balance ? "Уточнить остаток из консоли" : "Указать остаток", disabled: update.isPending, onSelect: () => setEditing({ id: account.id, mode: "reading" }) },
                            account.enabled
                              ? { label: "Выключить", danger: true, disabled: update.isPending || !account.configured, onSelect: () => { setDisableError(null); setDisabling(account); } }
                              : { label: "Включить", disabled: update.isPending || !account.configured, hint: account.configured ? undefined : "Ключа этого счёта нет на сервере", onSelect: () => change(account.id, { enabled: true }) },
                          ]}
                        />
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="row-detail">
                        <td colSpan={6}>
                          <div className="row-detail-body">
                            <KeyValue
                              rows={[
                                {
                                  label: "Считаем от",
                                  value: !balance
                                    ? null
                                    : balance.readSource === "credit_refusal"
                                      ? `$0 — ${formatDateTime(balance.readAt)} Anthropic отказал: денег не было`
                                      : `${formatAiUsd(balance.readMicroUsd)}: ввели вы ${formatDateTime(balance.readAt)}`,
                                },
                                {
                                  label: "Пришло с тех пор",
                                  value: balance && balance.credits.length > 0
                                    ? balance.credits.map((credit) => `${credit.kind === "monthly" ? "кредит" : "докупка"} ${formatAiUsd(credit.microUsd)} ${formatDateTime(credit.at)}`).join("; ")
                                    : balance ? "ничего" : null,
                                },
                                { label: "Потрачено с тех пор", value: balance ? formatAiUsd(balance.spentSinceMicroUsd) : null },
                                {
                                  label: "Ежемесячный кредит",
                                  value: account.monthlyCredit
                                    ? `${formatAiUsd(account.monthlyCredit.microUsd)}, продление ${account.monthlyCredit.day}-го${account.monthlyCredit.nextExpectedAt ? `, следующий ~${formatDate(account.monthlyCredit.nextExpectedAt)}` : ""}`
                                    : "не задан (настройка «Anthropic: ежемесячный кредит и день продления»)",
                                },
                                ...(balance?.provider ? [{
                                  label: "По счёту Anthropic",
                                  value: `≈ ${formatAiUsd(balance.provider.estimatedMicroUsd)}${balance.provider.runsOutAt && balance.provider.estimatedMicroUsd > 0 ? `, до ${formatDateTime(balance.provider.runsOutAt)}` : ""}`,
                                }] : []),
                                { label: "Последний вызов", value: account.lastUsedAt ? formatDateTime(account.lastUsedAt) : null },
                                { label: "Состояние с", value: account.statusChangedAt ? formatDateTime(account.statusChangedAt) : null },
                              ]}
                            />
                            {account.statusReason && <Disclosure label="Подробнее"><p>{account.statusReason}</p></Disclosure>}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <VoiceLine />
        {data.unattributed30dMicroUsd > 0 && (
          <div className="card-footer justify-start">
            Ещё {formatAiUsd(data.unattributed30dMicroUsd)} за 30 дней потрачено до того, как Hub начал отмечать счёт.
          </div>
        )}
      </>
    );
  }

  const others = data?.accounts.filter((account) => account.id !== disabling?.id && working(account)) ?? [];
  const order = data?.accounts ?? [];
  const at = disabling ? order.findIndex((account) => account.id === disabling.id) : -1;
  const next = disabling ? [...order.slice(at + 1), ...order.slice(0, at)].find(working) ?? null : null;

  return (
    <section id={isHubBeta ? "ai-wallet" : undefined} className={isHubBeta ? "card ai-wallet" : "card"} aria-label={isHubBeta ? "Счета ИИ" : undefined} aria-labelledby={isHubBeta ? undefined : "ai-money-title"}>
      {isHubBeta ? (
        <>
          {data && isError && <div className="card-body pb-0"><QueryNotice error stale retry={refetch} at={dataUpdatedAt} /></div>}
          {data && order.length > 0 ? (
            <details open={data.forecast.low || !!data.forecast.gap || data.forecast.missing.length > 0 || !order.some(working)}>
              {content}
            </details>
          ) : (
            <>
              <div className="card-header"><h2 className="card-title">Счета ИИ</h2></div>
              {content}
            </>
          )}
        </>
      ) : (
        <>
          <div className="card-header">
            <div className="min-w-0">
              <h2 id="ai-money-title" className="card-title">Деньги на ИИ<span className="ai-subtitle-note">сейчас</span></h2>
              <p className="card-description">
                Hub тратит счета по очереди. Кончились деньги — сам переходит к следующему. Остаток Anthropic не сообщает, Hub
                считает его сам: ноль, когда Anthropic отказал, плюс ежемесячный кредит и ваши докупки, минус свои траты.
                Докупили — «Положил деньги» в меню счёта. Если деньги скоро кончатся, Hub заранее напишет в Telegram.
              </p>
            </div>
          </div>
          {content}
        </>
      )}
      {disabling && (
        <ConfirmModal
          title={`Выключить счёт ${disabling.label}?`}
          message={others.length === 0
            ? "Других рабочих счетов нет: ИИ перестанет работать у всех чаттеров."
            : disabling.serving && next
              ? `Hub сразу перейдёт на счёт ${next.label}.`
              : "Hub будет пропускать этот счёт в очереди."}
          facts={[
            { label: "Какой счёт", value: `${disabling.label}${disabling.keyHint ? `, ключ …${disabling.keyHint}` : ""}` },
            { label: "Сейчас", value: `${accountStatus(disabling).word}${disabling.balance ? `, остаток ≈ ${formatAiUsd(disabling.balance.estimatedMicroUsd)}` : ""}` },
            { label: "Дальше тратится", value: next?.label ?? "ничего" },
            { label: "Отменить", value: "Можно: «Включить» в этой же строке" },
          ]}
          confirmLabel={`Выключить ${disabling.label}`}
          pendingLabel="Выключаем…"
          tone={others.length === 0 ? "danger" : "primary"}
          initialFocus={others.length === 0 ? "cancel" : "first"}
          error={disableError !== null ? <><SaveFailure cause={disableError} /><Disclosure label="Подробнее"><p>{errorText(disableError)}</p></Disclosure></> : undefined}
          isPending={update.isPending}
          onConfirm={() => update.mutate({ accountId: disabling.id, body: { enabled: false } }, {
            onSuccess: () => setDisabling(null),
            onError: setDisableError,
          })}
          onClose={() => setDisabling(null)}
        />
      )}
    </section>
  );
}
