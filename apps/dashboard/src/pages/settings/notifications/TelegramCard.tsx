import { useRef, useState, type ReactNode, type RefObject } from "react";
import type { NotificationsSettingsResponse } from "@agency_hub_core/contracts";
import { toast } from "sonner";
import { useDiscoverTelegramChats, type useSendTestMessage, type useUpdateNotificationsSettings } from "@/api/adminNotifications";
import { Button, Card, Confirm, Field, Modal, StatusBadge, TextInput } from "@agency_hub_core/ui";
import { formatMomentAgo } from "@agency_hub_core/look/format";
import { TELEGRAM_STATUS } from "@agency_hub_core/ui/statusWords";
import { toastError } from "@agency_hub_core/ui/settingsFeedback";
import { chatTypeRu, telegramErrorRu } from "./notificationsView.js";
import { SwitchRow } from "./SwitchRow.js";

type DiscoveredChat = { id: string; type: string; title: string };

const CONNECTION = {
  connected: TELEGRAM_STATUS.connected,
  last_message_failed: TELEGRAM_STATUS.notDelivered,
  untested: TELEGRAM_STATUS.unchecked,
} as const;

function ChatIdField({ id, chatIdRef, defaultValue, onDetect, isDetecting, detectedChats, onPick }: {
  id?: string;
  chatIdRef: RefObject<HTMLInputElement | null>;
  defaultValue: string;
  onDetect: () => void;
  isDetecting: boolean;
  detectedChats: DiscoveredChat[] | null;
  onPick: (id: string) => void;
}) {
  return (
    <div>
      <div className="flex gap-2 max-md:flex-wrap">
        <TextInput ref={chatIdRef} id={id} aria-label="ID чата" defaultValue={defaultValue} placeholder="ID чата: 123456789 или -100…" />
        <Button loading={isDetecting} onClick={onDetect}>{isDetecting ? "Ищем…" : "Найти чат"}</Button>
      </div>
      {detectedChats && detectedChats.length > 0 && (
        <ul className="settings-chat-list" aria-label="Найденные чаты">
          {detectedChats.map((chat) => (
            <li key={chat.id}>
              <button type="button" className="settings-chat-option" onClick={() => onPick(chat.id)}>
                <span className="font-medium">{chat.title}</span>
                <span className="text-14 text-ink-2">{chatTypeRu(chat.type)}, {chat.id}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <li className="settings-step">
      <span aria-hidden="true" className="settings-step-number">{number}</span>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="font-medium">{title}</p>
        {children}
      </div>
    </li>
  );
}

/**
 * The bot's chat: connect it, change it, check it, and the main switch of every
 * automatic message. The token stays out of React's state: its field is read by a
 * ref, as before. Every write is the form's, never a page's.
 */
export function TelegramCard({ settings, isError, update, sendTest }: {
  settings: NotificationsSettingsResponse;
  /** The settings did not refresh: nothing is written. */
  isError: boolean;
  update: ReturnType<typeof useUpdateNotificationsSettings>;
  sendTest: ReturnType<typeof useSendTestMessage>;
}) {
  const discoverChats = useDiscoverTelegramChats();
  const botTokenRef = useRef<HTMLInputElement>(null);
  const chatIdRef = useRef<HTMLInputElement>(null);
  const [detectedChats, setDetectedChats] = useState<DiscoveredChat[] | null>(null);
  const [botUsername, setBotUsername] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<"test" | "clear" | "off" | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const busy = update.isPending || sendTest.isPending;
  const blocked = busy || isError;

  // After saving the credentials a real test is sent, so the state reflects an
  // actual delivery and not «credentials exist».
  function verifyAfterSave() {
    sendTest.mutate(undefined, {
      onSuccess: (result) => {
        if (result.status === "sent") toast.success("Подключено: проверочное сообщение отправлено");
        else toastError("Сохранено, но проверочное сообщение не дошло");
      },
      onError: () => toastError("Сохранено, но проверочное сообщение не дошло"),
    });
  }

  async function handleSaveCredentials(): Promise<boolean> {
    if (blocked) return false;
    const botToken = botTokenRef.current?.value?.trim() || undefined;
    const chatId = chatIdRef.current?.value?.trim() || undefined;
    // A field is satisfied if it is already stored (the DB or the server's settings)
    // or entered now: a partial setup lets the owner give only the missing piece.
    const haveToken = settings.botTokenSet || !!botToken;
    const haveChat = !!settings.chatId || !!chatId;
    if (!haveToken || !haveChat) {
      toastError("Нужны и токен бота, и ID чата");
      return false;
    }
    if (!botToken && !chatId) {
      toastError("Нечего сохранять");
      return false;
    }
    try {
      await update.mutateAsync({ botToken, chatId });
      setDetectedChats(null);
      if (botTokenRef.current) botTokenRef.current.value = "";
      verifyAfterSave();
      return true;
    } catch {
      toastError("Не удалось сохранить данные Telegram");
      return false;
    }
  }

  async function handleClearCredentials() {
    if (blocked) return;
    setConfirmError(null);
    try {
      await update.mutateAsync({ botToken: null, chatId: null });
      toast.success("Сохранённые данные удалены");
      setDetectedChats(null);
      setBotUsername(null);
      if (botTokenRef.current) botTokenRef.current.value = "";
      if (chatIdRef.current) chatIdRef.current.value = "";
      setConfirm(null);
    } catch {
      setConfirmError("Не удалось удалить данные. Сохранённые токен и чат остались.");
    }
  }

  // Asks the hub to call getMe and getUpdates, so the chat is picked from a list.
  function handleDetectChats() {
    const botToken = botTokenRef.current?.value?.trim() || undefined;
    discoverChats.mutate({ botToken }, {
      onSuccess: (result) => {
        setBotUsername(result.botUsername);
        if (result.chats.length === 0) {
          setDetectedChats(null);
          toast.message("Чатов пока нет: откройте бота в Telegram, напишите ему что-нибудь и нажмите «Найти чат» ещё раз.");
          return;
        }
        if (result.chats.length === 1) {
          const only = result.chats[0]!;
          if (chatIdRef.current) chatIdRef.current.value = only.id;
          setDetectedChats(null);
          toast.success(`Найден чат: ${only.title}`);
          return;
        }
        setDetectedChats(result.chats);
        toast.success(`Найдено чатов: ${result.chats.length}, выберите нужный`);
      },
      onError: () => toastError("Не удалось связаться с Telegram"),
    });
  }

  function handlePickChat(id: string) {
    if (chatIdRef.current) chatIdRef.current.value = id;
    setDetectedChats(null);
  }

  function handleSendTest() {
    sendTest.mutate(undefined, {
      onSuccess: (result) => {
        setConfirm(null);
        if (result.status === "sent") toast.success("Проверочное сообщение отправлено");
        else toastError(`Проверочное сообщение не отправилось: ${telegramErrorRu(result.error)}`);
      },
      onError: () => {
        setConfirm(null);
        toastError("Проверочное сообщение не отправилось: Hub не ответил");
      },
    });
  }

  function setEnabled(value: boolean) {
    if (blocked) return;
    setConfirmError(null);
    update.mutate({ enabled: value }, {
      onSuccess: () => setConfirm(null),
      onError: () => {
        if (confirm === "off") setConfirmError("Настройка не сохранилась. Оповещения остались включены.");
        else toastError("Настройка не сохранилась");
      },
    });
  }

  const masterSwitch = (
    <div className="settings-card-switches">
      <SwitchRow
        title="Оповещения включены"
        hint="Если выключить, автоматические оповещения и отчёт по расписанию не отправляются. Ручные действия работают."
        checked={settings.enabled}
        disabled={blocked}
        onChange={(next) => {
          if (next) setEnabled(true);
          else { setConfirmError(null); setConfirm("off"); }
        }}
      />
    </div>
  );
  const chatField = (id?: string) => (
    <ChatIdField
      id={id}
      chatIdRef={chatIdRef}
      defaultValue={settings.chatId ?? ""}
      onDetect={handleDetectChats}
      isDetecting={discoverChats.isPending}
      detectedChats={detectedChats}
      onPick={handlePickChat}
    />
  );
  const botFound = botUsername ? `Бот найден: @${botUsername}` : undefined;

  return (
    <>
      {!settings.configured ? (
        <Card title="Подключите Telegram" description="Hub будет присылать в чат оповещения о сбоях и ежедневный отчёт." padding="none">
          <ol className="settings-steps">
            <Step number={1} title="Создайте бота у @BotFather в Telegram и вставьте его токен">
              <TextInput ref={botTokenRef} aria-label="Токен бота" type="password" placeholder="7123456789:AAH…" />
              {botFound && <p className="ui-field__hint">{botFound}</p>}
              {settings.botTokenSet && (
                <p className="ui-field__hint">
                  Токен уже задан{settings.botTokenSource === "env" ? " (в настройках сервера)" : ""}: оставьте поле пустым, чтобы его не менять.
                </p>
              )}
            </Step>
            <Step number={2} title="Напишите боту любое сообщение и нажмите «Найти чат»">{chatField()}</Step>
            <Step number={3} title="Сохраните: Hub отправит проверочное сообщение">
              <Button variant="primary" loading={busy} disabled={isError} onClick={() => void handleSaveCredentials()}>
                {update.isPending ? "Сохраняем…" : sendTest.isPending ? "Проверяем…" : "Сохранить и проверить"}
              </Button>
            </Step>
          </ol>
          {masterSwitch}
        </Card>
      ) : (
        <Card
          title={(
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              Telegram
              <StatusBadge status={CONNECTION[settings.connectionStatus as keyof typeof CONNECTION] ?? TELEGRAM_STATUS.unchecked} />
            </span>
          )}
          description={(
            <>
              {settings.chatId ? <>Чат {settings.chatId}{settings.chatIdSource === "env" && " (задан в настройках сервера)"}</> : "Чат не задан"}
              {settings.lastMessageAt && <>. Последнее сообщение {formatMomentAgo(settings.lastMessageAt)}</>}
              {settings.connectionStatus === "untested" && <span className="block">Отправьте проверочное сообщение, чтобы убедиться, что оно доходит.</span>}
              {settings.lastMessageError && (
                <span className="mt-1 block text-14 text-bad-text" title={settings.lastMessageError}>{telegramErrorRu(settings.lastMessageError)}</span>
              )}
            </>
          )}
          actions={(
            <>
              <Button size="sm" onClick={() => setEditing(true)}>Изменить данные</Button>
              <Button size="sm" loading={sendTest.isPending} disabled={blocked} onClick={() => setConfirm("test")}>
                {sendTest.isPending ? "Отправляем…" : "Отправить проверку"}
              </Button>
            </>
          )}
          padding="none"
        >
          {masterSwitch}
        </Card>
      )}

      {editing && (
        <Modal
          title="Данные Telegram"
          onClose={() => { if (!busy) setEditing(false); }}
          explicitCloseOnly
          actions={(
            <>
              <Button
                variant="danger-outline"
                className="mr-auto"
                disabled={blocked}
                onClick={() => { setEditing(false); setConfirmError(null); setConfirm("clear"); }}
              >
                Удалить сохранённые данные
              </Button>
              <Button disabled={busy} onClick={() => setEditing(false)}>Отмена</Button>
              <Button
                variant="primary"
                loading={update.isPending}
                disabled={blocked}
                onClick={() => void handleSaveCredentials().then((saved) => { if (saved) setEditing(false); })}
              >
                {update.isPending ? "Сохраняем…" : "Сохранить и проверить"}
              </Button>
            </>
          )}
        >
          <Field label="Токен бота" hint={botFound}>
            {(control) => <TextInput {...control} ref={botTokenRef} type="password" placeholder="Новый токен (пусто: оставить текущий)" />}
          </Field>
          <Field label="ID чата">{({ id }) => chatField(id)}</Field>
          <p className="text-14 text-ink-2">После сохранения Hub отправит проверочное сообщение в этот чат.</p>
        </Modal>
      )}

      {confirm === "test" && (
        <Confirm
          title="Отправить проверочное сообщение?"
          message="Hub отправит короткое сообщение в Telegram."
          facts={[
            { label: "Куда", value: settings.chatId ? `чат ${settings.chatId}` : "чат не задан" },
            { label: "Отменить", value: "Нельзя: сообщение останется в чате" },
          ]}
          confirmLabel="Отправить проверку"
          pendingLabel="Отправляем…"
          tone="primary"
          isPending={sendTest.isPending}
          onConfirm={handleSendTest}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm === "clear" && (
        <Confirm
          title="Удалить сохранённые токен бота и ID чата?"
          message="Если они заданы в настройках сервера, снова начнут действовать те. Чтобы остановить автоматические сообщения, выключите «Оповещения включены»."
          facts={[{ label: "Отменить", value: "Нельзя: токен придётся вставить заново" }]}
          confirmLabel="Удалить данные"
          pendingLabel="Удаляем…"
          error={confirmError}
          isPending={update.isPending}
          onConfirm={() => void handleClearCredentials()}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm === "off" && (
        <Confirm
          title="Выключить оповещения?"
          message="Перестанут приходить сообщения о сбоях и отчёт по расписанию. Сбои останутся на экране «Сбои»."
          facts={[{ label: "Отменить", value: "Можно: включите обратно" }]}
          confirmLabel="Выключить оповещения"
          pendingLabel="Выключаем…"
          tone="primary"
          error={confirmError}
          isPending={update.isPending}
          onConfirm={() => setEnabled(false)}
          onClose={() => setConfirm(null)}
        />
      )}
    </>
  );
}
