import { KeyRound, LogOut, RotateCcw } from "lucide-react";
import { useState, type ReactNode } from "react";
import { platformWord } from "@agency_hub_core/look";
import { Button, Card, Checkbox, Confirm, Disclosure, EmptyState, ErrorState, Field, Modal, Money, Notice, PageLabels, SkeletonText, TextInput, toast } from "@agency_hub_core/ui";
import {
  LINK_KIND_LABEL,
  REVOCATION_LABEL,
  deviceRevokedReasonLabel,
  linkStateLabel,
  restoreMessage,
  splitDevices,
  teamStatus,
} from "@agency_hub_core/ui/teamAccess";
import { Link } from "react-router";
import { useViewer } from "./registry";
import {
  pagesByModel,
  useAccessPages,
  useAccessUsers,
  useAiLimit,
  useCreateLink,
  useDeactivate,
  useDeleteUser,
  useReactivate,
  useRevokeAllDevices,
  useRevokeDevice,
  useRevokeLink,
  useTerminateAccess,
  useUserDevices,
  useUserLinks,
  type AdminUser,
  type DeviceItem,
  type LinkItem,
} from "./data";
import { LinkReveal, type RevealedLink } from "./LinkReveal";
import { usePageAccess } from "./pageAccess";
import { whenWords } from "@agency_hub_core/ui/people/when";

/**
 * One login's access: on the card's «Входы и устройства» the sign-in links, devices, the AI limit and ending the access
 * (`part: "logins"`), on «Доступ к страницам» the pages (`part: "pages"`). A pending invite offers «Отменить
 * приглашение», a disabled person «Восстановить доступ», the owner cannot be switched off; deleting the account sits at
 * the very bottom, folded, behind typing the login. The owner's only: Hub refuses everyone else.
 */

type Asking =
  | { kind: "revokeAllDevices" | "terminateAccess" | "deactivate" | "cancelInvite" | "reactivate" }
  | { kind: "device"; device: DeviceItem }
  | { kind: "link"; link: LinkItem }
  | { kind: "newLink"; linkKind: "invite" | "password_reset" }
  | { kind: "delete" };

const WORKS: ReadonlySet<string> = new Set(["chatter", "team_lead", "content_manager"]);

function Block({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return <Card title={title} actions={aside}><div className="flex flex-col gap-3">{children}</div></Card>;
}

export function PersonAccess({ userId, part, onChanged }: {
  userId: number;
  /** Which tab of the card: the login's sign-in and devices, or its pages. */
  part: "logins" | "pages";
  /** The login or its pages changed, or the account is deleted. */
  onChanged: () => void;
}) {
  const { meId } = useViewer();
  const users = useAccessUsers();
  const user = users.data?.find((one) => one.id === userId && !one.deletedAt) ?? null;
  if (!users.data) {
    return users.isError
      ? <ErrorState onRetry={() => void users.refetch()} retrying={users.isFetching} />
      : <SkeletonText lines={6} />;
  }
  if (!user) {
    return <EmptyState title="Сотрудник больше недоступен">Этот аккаунт удалён или больше не доступен.</EmptyState>;
  }
  return part === "pages"
    ? <PagesBlock key={user.id} user={user} onChanged={onChanged} />
    : <LoginBlocks key={user.id} user={user} meId={meId} onChanged={onChanged} />;
}

function LoginBlocks({ user, meId, onChanged }: { user: AdminUser; meId: number | null; onChanged: () => void }) {
  const status = teamStatus(user);
  const owner = user.role === "owner";
  const canDelete = !owner && meId !== null && meId !== user.id;
  // The link-minting mutation is the panel's: the panel stays while its question and the reveal are open.
  const createLink = useCreateLink();
  const [revealed, setRevealed] = useState<RevealedLink | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);

  // The state first, its one way on under the words.
  const notice = status === "disabled" && user.disabledAt ? (
    <Notice
      tone="off"
      title={`Доступ отключён ${whenWords(user.disabledAt)}`}
      actionPlacement="below"
      action={<Button variant="primary" size="sm" icon={RotateCcw} onClick={() => setAsking({ kind: "reactivate" })}>Восстановить доступ</Button>}
    >
      Логин и история сохранены: восстановите доступ, если возвращается тот же человек.
    </Notice>
  ) : status === "invited" ? (
    // The invite's two ways on, side by side (З3): send it again, or call it off. The link itself only says how long it lives.
    <Notice
      title="Ждёт регистрации"
      actionPlacement="below"
      action={(
        <>
          <Button size="sm" onClick={() => setAsking({ kind: "newLink", linkKind: "invite" })}>Отправить заново</Button>
          <Button size="sm" variant="ghost" onClick={() => setAsking({ kind: "cancelInvite" })}>Отменить приглашение</Button>
        </>
      )}
    >
      Человек ещё не открыл приглашение и не придумал пароль, поэтому войти не может.
    </Notice>
  ) : null;

  const end = <EndBlock user={user} canDelete={canDelete} busy={createLink.isPending} onAsk={setAsking} />;
  // On the tab, a short «Аккаунт» (only «Удалить навсегда» left: invited, disabled) fills a column's foot instead of a
  // full-width card for one fold; the active person's «Закрыть доступ» stays across, under everything.
  const shortEnd = status !== "active" && !owner;

  return (
    <div className="flex flex-col gap-6">
      {notice}
      <div className="people-grid">
        <div className="flex flex-col gap-6">
          <LinksBlock user={user} onAsk={setAsking} />
          {status === "active" && <AiLimitBlock userId={user.id} />}
          {shortEnd && status === "disabled" && end}
        </div>
        <div className="flex flex-col gap-6">
          {status !== "invited" && <DevicesBlock user={user} onAsk={setAsking} />}
          {shortEnd && status === "invited" && end}
        </div>
      </div>
      {!shortEnd && end}

      {asking && (
        <Question
          asking={asking}
          user={user}
          createLink={createLink}
          onClose={() => setAsking(null)}
          onLink={(link) => {
            setAsking(null);
            setRevealed(link);
          }}
          onChanged={onChanged}
        />
      )}
      {revealed && (
        <LinkReveal
          link={revealed}
          onClose={() => {
            // The secret leaves memory with the window.
            createLink.reset();
            setRevealed(null);
          }}
        />
      )}
    </div>
  );
}

// ── pages ────────────────────────────────────────────────────────────────────

function PagesBlock({ user, onChanged }: { user: AdminUser; onChanged: () => void }) {
  const all = useAccessPages();
  const pageAccess = usePageAccess(onChanged);
  const assigned = new Set(user.assignedPages.map((page) => page.label));
  const count = user.assignedPages.length;
  const title = <>Страницы <span className="access-count">{count}</span></>;
  if (user.role === "owner") {
    // Hub gives the owner no page filter: ticks would change nothing (D11).
    return (
      <Block title="Страницы">
        <p className="access-text">Владелец видит все страницы, назначать их не нужно.</p>
      </Block>
    );
  }
  if (user.disabledAt) {
    return (
      <Block title="Сохранённые страницы">
        <p className="access-text">После восстановления доступа сотрудник снова сможет работать с этими страницами.</p>
        {count === 0 ? <p className="access-hint">Страниц пока нет.</p> : <PageLabels labels={user.assignedPages.map((page) => page.label)} max={6} className="text-15" />}
      </Block>
    );
  }
  if (!all.data) {
    return (
      <Block title={title}>
        {all.isError ? <ErrorState compact title="Список страниц не пришёл" onRetry={() => void all.refetch()} retrying={all.isFetching} /> : <SkeletonText lines={4} />}
      </Block>
    );
  }
  return (
    <Block title={title}>
      <div className="grid gap-4">
        {pagesByModel(all.data).map((model) => {
          const picked = model.pages.filter((page) => assigned.has(page.label)).length;
          const busy = model.pages.some((page) => pageAccess.busy(user.id, page.label));
          return (
            <div key={model.modelSlug} className="grid gap-2.5">
              {model.pages.length > 1 ? (
                <Checkbox
                  className="flex font-semibold"
                  label={<span className="access-words">{model.modelName}<span className="access-hint">вся модель</span></span>}
                  checked={picked === model.pages.length}
                  indeterminate={picked > 0}
                  disabled={busy}
                  onChange={() => pageAccess.toggleModel(user, model, assigned)}
                />
              ) : <span className="pl-7 text-15 font-semibold">{model.modelName}</span>}
              <div className="grid grid-cols-[repeat(auto-fill,minmax(184px,1fr))] gap-x-4 gap-y-2.5 pl-7">
                {model.pages.map((page) => (
                  <Checkbox
                    key={page.label}
                    label={<span className="access-words">{page.label}<span className="access-hint">{platformWord(page.platform)}</span></span>}
                    checked={assigned.has(page.label)}
                    disabled={pageAccess.busy(user.id, page.label)}
                    onChange={() => pageAccess.toggle(user, page, assigned.has(page.label))}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {pageAccess.dialog}
    </Block>
  );
}

// ── links ────────────────────────────────────────────────────────────────────

function LinksBlock({ user, onAsk }: { user: AdminUser; onAsk: (asking: Asking) => void }) {
  const links = useUserLinks(user.id);
  const status = teamStatus(user);
  const disabled = status === "disabled";
  const active = (links.data ?? []).filter((link) => link.state === "active");
  const history = (links.data ?? []).filter((link) => link.state !== "active");
  return (
    <Block
      title="Вход по ссылке"
      aside={status === "active" && WORKS.has(user.role)
        ? <Button size="sm" icon={KeyRound} onClick={() => onAsk({ kind: "newLink", linkKind: "password_reset" })}>Сбросить пароль ссылкой</Button>
        : undefined}
    >
      {links.isError && <Notice tone="warning">{links.data ? "История ссылок не обновилась" : "История ссылок недоступна"}</Notice>}
      {links.isLoading && !links.data && <SkeletonText lines={2} />}
      {links.data && active.length === 0 && !disabled && (
        <p className="access-text">
          {status === "invited" ? "Действующей ссылки нет: отправьте приглашение заново." : status === "active" ? "Действующих ссылок нет. Пароль задан: человек входит сам." : "Действующих ссылок нет."}
        </p>
      )}
      {active.length > 0 && (
        <ul className="access-list">
          {active.map((link) => (
            <li key={link.id} className="access-list__row">
              <span className="access-list__main">
                {LINK_KIND_LABEL[link.kind]}
                <span className="access-hint">{linkStateLabel(link, whenWords)} · создана {whenWords(link.createdAt)}</span>
              </span>
              {/* An invite's link too: it stops working, the person stays invited («Отправить заново» makes a new one). */}
              {!disabled && <Button size="sm" variant="ghost" onClick={() => onAsk({ kind: "link", link })}>Отозвать ссылку</Button>}
            </li>
          ))}
        </ul>
      )}
      {disabled && <p className="access-text">Действующих ссылок нет. Новые можно создать после восстановления доступа.</p>}
      {history.length > 0 && (
        <Disclosure summary="История ссылок" hint={String(history.length)}>
          <ul className="access-list access-list--quiet">
            {history.map((link) => (
              <li key={link.id} className="access-list__row">
                <span className="access-list__main">
                  {LINK_KIND_LABEL[link.kind]}
                  <span className="access-hint">{linkStateLabel(link, whenWords)} · создана {whenWords(link.createdAt)}</span>
                </span>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </Block>
  );
}

// ── devices ──────────────────────────────────────────────────────────────────

function DevicesBlock({ user, onAsk }: { user: AdminUser; onAsk: (asking: Asking) => void }) {
  const devices = useUserDevices(user.id);
  const { active, history } = splitDevices(devices.data ?? []);
  return (
    <Block title={<>Устройства <span className="access-count">{active.length}</span></>}>
      {devices.isError && <Notice tone="warning">{devices.data ? "Список устройств не обновился" : "Список устройств недоступен"}</Notice>}
      {devices.isLoading && !devices.data && <SkeletonText lines={2} />}
      {devices.data && active.length === 0 && <p className="access-text">Сейчас ни одного входа.</p>}
      {active.length > 0 && (
        <ul className="access-list access-list--hover">
          {active.map((device) => (
            <li key={device.id} className="access-list__row">
              <span className="access-list__main">
                {device.label}
                <span className="access-hint">
                  {device.lastUsedAt ? `вход использован ${whenWords(device.lastUsedAt)}` : "ещё ни разу не использовался"}
                  {device.lastClientVersion && ` · версия ${device.lastClientVersion}`}
                </span>
              </span>
              {/* On hover and focus of its row only: no column of identical buttons (Д3). */}
              <Button className="access-on-hover" size="sm" variant="ghost" icon={LogOut} aria-label={`${REVOCATION_LABEL.device}: ${device.label}`} onClick={() => onAsk({ kind: "device", device })}>Завершить вход</Button>
            </li>
          ))}
        </ul>
      )}
      {history.length > 0 && (
        <Disclosure summary="Завершённые входы" hint={String(history.length)}>
          <ul className="access-list access-list--quiet">
            {history.map((device) => (
              <li key={device.id} className="access-list__row">
                <span className="access-list__main">
                  {device.label}
                  <span className="access-hint">
                    {deviceRevokedReasonLabel(device.revokedReason) ?? (device.revokedAt ? "вход завершён" : "срок истёк")} · {whenWords(device.revokedAt ?? device.expiresAt)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </Block>
  );
}

// ── the AI limit, read only ──────────────────────────────────────────────────

function AiLimitBlock({ userId }: { userId: number }) {
  const limit = useAiLimit(userId);
  return (
    <Block title="Лимит ИИ на день" aside={<Link className="access-link" to="/settings/ai/limits">Изменить в настройках</Link>}>
      {limit.isLoading && !limit.data ? <SkeletonText lines={1} /> : !limit.data ? (
        <ErrorState compact onRetry={() => void limit.refetch()} retrying={limit.isFetching} />
      ) : !limit.data.row ? (
        <p className="access-text">Лимита и трат ИИ сегодня нет.</p>
      ) : limit.data.row.dailyLimitMicroUsd === null ? (
        <p className="access-text">Личного лимита нет, сегодня потрачено <Money microUsd={limit.data.row.spentMicroUsd} /></p>
      ) : (
        <p className="access-text"><Money microUsd={limit.data.row.dailyLimitMicroUsd} strong /> в день, сегодня потрачено <Money microUsd={limit.data.row.spentMicroUsd} /></p>
      )}
    </Block>
  );
}

// ── switching off ────────────────────────────────────────────────────────────

function EndBlock({ user, canDelete, busy, onAsk }: { user: AdminUser; canDelete: boolean; busy: boolean; onAsk: (asking: Asking) => void }) {
  const status = teamStatus(user);
  const owner = user.role === "owner";
  const active = status === "active";
  // An invite or a switched-off person keeps only «Удалить навсегда» here: without it, no block at all.
  if (!owner && !active && !canDelete) return null;
  return (
    <Block title={active ? "Закрыть доступ" : "Аккаунт"}>
      {owner && (
        <p className="access-text">
          Владельца нельзя деактивировать и нельзя завершить все его входы: иначе консоль осталась бы без хозяина. Пароль владелец меняет сам.
        </p>
      )}
      {/* An invite is called off in its notice above (З3): here only the account itself. */}
      {!owner && active && (
        <div className="access-end">
          <p className="access-text">Все входы и ссылки перестанут работать. Логин, история, роль и страницы сохранятся, доступ можно будет восстановить.</p>
          <Button variant="danger-outline" onClick={() => onAsk({ kind: "deactivate" })}>Отключить доступ</Button>
        </div>
      )}
      {active && (
        <Disclosure summary="Другие способы завершить доступ">
          <ul className="access-list">
            <li className="access-list__row">
              <span className="access-list__main access-list__main--text">Расширение и приложение на всех устройствах попросят войти заново. Консоль и пароль не затрагиваются.</span>
              <Button size="sm" onClick={() => onAsk({ kind: "revokeAllDevices" })}>{REVOCATION_LABEL.allDevices}</Button>
            </li>
            {!owner && (
              <li className="access-list__row">
                <span className="access-list__main access-list__main--text">Завершатся входы на всех устройствах, в консоли и все ссылки. Пароль продолжит работать.</span>
                <Button size="sm" onClick={() => onAsk({ kind: "terminateAccess" })}>{REVOCATION_LABEL.allAccess}</Button>
              </li>
            )}
          </ul>
        </Disclosure>
      )}
      {canDelete && (
        <Disclosure summary="Удалить аккаунт навсегда" className="mt-1">
          <div className="access-end">
            <p className="access-text">Необратимо, логин освободится. История работы сохранится за прежним сотрудником. Обычно достаточно отключить доступ.</p>
            <Button variant="danger-outline" size="sm" disabled={busy} onClick={() => onAsk({ kind: "delete" })}>Удалить аккаунт…</Button>
          </div>
        </Disclosure>
      )}
    </Block>
  );
}

// ── the questions ────────────────────────────────────────────────────────────

const FAILURE = {
  revokeAllDevices: "Не удалось отозвать устройства: Hub вернул ошибку.",
  terminateAccess: "Не удалось завершить входы: Hub вернул ошибку.",
  deactivate: "Не удалось отключить доступ: Hub вернул ошибку.",
  cancelInvite: "Не удалось отключить доступ: Hub вернул ошибку.",
  reactivate: "Не удалось восстановить доступ: Hub вернул ошибку.",
  device: "Не удалось завершить вход: Hub вернул ошибку.",
  link: "Не удалось отозвать ссылку: Hub вернул ошибку.",
  newLink: "Не удалось создать ссылку: Hub вернул ошибку.",
} as const;

function Question({ asking, user, createLink, onClose, onLink, onChanged }: {
  asking: Asking;
  user: AdminUser;
  createLink: ReturnType<typeof useCreateLink>;
  onClose: () => void;
  onLink: (link: RevealedLink) => void;
  onChanged: () => void;
}) {
  const name = user.username;
  const revokeAllDevices = useRevokeAllDevices(user.id);
  const terminateAccess = useTerminateAccess(user.id);
  const deactivate = useDeactivate(user.id);
  const reactivate = useReactivate(user.id);
  const revokeDevice = useRevokeDevice(user.id);
  const revokeLink = useRevokeLink(user.id);
  const [problem, setProblem] = useState<string | null>(null);

  if (asking.kind === "delete") {
    return <DeleteQuestion user={user} onClose={onClose} onDeleted={onChanged} />;
  }

  const spec = (() => {
    switch (asking.kind) {
      case "revokeAllDevices":
        return {
          title: `${REVOCATION_LABEL.allDevices}: ${name}?`,
          message: "Расширение и приложение на всех устройствах перестанут работать и попросят войти заново. Вход в консоль и пароль не затрагиваются.",
          confirmLabel: "Отозвать",
          pending: revokeAllDevices.isPending,
          run: async () => {
            const result = await revokeAllDevices.mutateAsync();
            toast.success(result.revokedCount > 0 ? `Устройства отозваны: ${result.revokedCount}` : "Отзывать было нечего");
          },
        };
      case "terminateAccess":
        return {
          title: `${REVOCATION_LABEL.allAccess}: ${name}?`,
          message: "Завершатся входы на всех устройствах, вход в консоль и все действующие ссылки. Человек останется в команде и сможет войти заново со своим паролем.",
          confirmLabel: "Завершить",
          pending: terminateAccess.isPending,
          run: async () => {
            await terminateAccess.mutateAsync();
            toast.success(`Все входы ${name} завершены`);
          },
        };
      case "deactivate":
      case "cancelInvite":
        return {
          title: asking.kind === "cancelInvite" ? `Отменить приглашение ${name}?` : `Отключить доступ ${name}?`,
          message: asking.kind === "cancelInvite"
            ? "Ссылка-приглашение перестанет работать. Логин (он останется занят), роль и страницы сохранятся: доступ можно будет восстановить."
            : "Все входы и ссылки перестанут работать. Логин (он останется занят), история, роль и страницы сохранятся: доступ можно будет восстановить.",
          confirmLabel: asking.kind === "cancelInvite" ? "Отменить приглашение" : "Отключить доступ",
          pending: deactivate.isPending,
          run: async () => {
            await deactivate.mutateAsync();
            toast.success(asking.kind === "cancelInvite" ? `Приглашение ${name} отменено` : `Доступ ${name} отключён`);
            onChanged();
          },
        };
      case "reactivate":
        return {
          title: `Восстановить доступ ${name}?`,
          message: restoreMessage(user),
          confirmLabel: "Восстановить доступ",
          tone: "primary" as const,
          pending: reactivate.isPending,
          run: async () => {
            await reactivate.mutateAsync();
            toast.success(`${name} снова в команде`);
            onChanged();
          },
        };
      case "device":
        return {
          title: `${REVOCATION_LABEL.device}: ${name}?`,
          message: `Расширение или приложение на этом устройстве у ${name} попросит войти заново. Другие устройства, консоль и пароль не затрагиваются.`,
          facts: [
            { label: "Кого", value: name },
            { label: "Устройство", value: `${asking.device.label}${asking.device.lastUsedAt ? `, вход использован ${whenWords(asking.device.lastUsedAt)}` : ""}` },
          ],
          confirmLabel: "Завершить вход",
          pending: revokeDevice.isPending,
          run: async () => {
            await revokeDevice.mutateAsync(asking.device.id);
            toast.success(`Вход на «${asking.device.label}» завершён`);
          },
        };
      case "link":
        return {
          title: `Отозвать ссылку: ${name}?`,
          message: user.registrationState === "invited"
            ? "Ссылка перестанет открываться. Пароль ещё не задан: войти человек не сможет, пока вы не создадите новое приглашение."
            : "Ссылка перестанет открываться. Пароль и входы на устройствах не затрагиваются.",
          facts: [{ label: "Ссылка", value: `${LINK_KIND_LABEL[asking.link.kind]}, ${linkStateLabel(asking.link, whenWords)}` }],
          confirmLabel: "Отозвать ссылку",
          pending: revokeLink.isPending,
          run: async () => {
            await revokeLink.mutateAsync(asking.link.id);
            toast.success("Ссылка отозвана");
          },
        };
      case "newLink":
        return {
          title: asking.linkKind === "invite" ? `Отправить приглашение ${name} заново?` : `Сбросить пароль ${name} ссылкой?`,
          message: "Новая ссылка отменяет прежнюю. Когда человек задаст пароль, все прежние входы завершатся.",
          facts: [
            { label: "Кому", value: name },
            { label: "Что дальше", value: "Hub создаст ссылку и покажет её один раз, с готовым сообщением для Telegram." },
          ],
          confirmLabel: asking.linkKind === "invite" ? "Создать приглашение" : "Создать ссылку",
          tone: "primary" as const,
          pending: createLink.isPending,
          run: async () => {
            const link = await createLink.mutateAsync({ userId: user.id, kind: asking.linkKind });
            onLink({ userId: user.id, username: name, kind: link.kind, secret: link.token, expiresAt: link.expiresAt, role: user.role });
          },
        };
    }
  })();

  return (
    <Confirm
      title={spec.title}
      message={spec.message}
      {...("facts" in spec ? { facts: spec.facts } : {})}
      confirmLabel={spec.confirmLabel}
      pendingLabel={asking.kind === "newLink" ? "Создаём…" : "Записываем…"}
      tone={"tone" in spec ? spec.tone : "danger"}
      error={problem ?? undefined}
      isPending={spec.pending}
      onConfirm={() => {
        if (spec.pending) return;
        setProblem(null);
        spec.run().then(() => {
          if (asking.kind !== "newLink") onClose();
        }, () => setProblem(FAILURE[asking.kind]));
      }}
      onClose={() => {
        if (!spec.pending) onClose();
      }}
    />
  );
}

/** Deleting an account asks for the login typed by hand, so a slip cannot do it. */
function DeleteQuestion({ user, onClose, onDeleted }: { user: AdminUser; onClose: () => void; onDeleted: () => void }) {
  const remove = useDeleteUser(user.id);
  const [typed, setTyped] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const matches = typed.trim() === user.username;
  const close = () => {
    if (!remove.isPending) onClose();
  };
  return (
    <Modal
      title={`Удалить аккаунт ${user.username}?`}
      onClose={close}
      size="confirm"
      explicitCloseOnly={remove.isPending}
      actions={problem ? <Button onClick={close}>Закрыть</Button> : (
        <>
          <Button disabled={remove.isPending} onClick={close}>Отмена</Button>
          <Button
            variant="danger"
            disabled={!matches}
            loading={remove.isPending}
            onClick={() => {
              if (!matches || remove.isPending) return;
              remove.mutateAsync().then(() => {
                toast.success(`Аккаунт ${user.username} удалён`);
                onClose();
                onDeleted();
              }, () => setProblem("Не удалось подтвердить удаление. Проверьте состояние сотрудника в списке."));
            }}
          >
            {remove.isPending ? "Удаляем…" : "Удалить навсегда"}
          </Button>
        </>
      )}
    >
      <p className="ui-modal__text">
        Все его входы, ссылки и доступ к страницам будут отозваны, аккаунт удалится без возможности восстановления. Логин освободится: новый
        сотрудник с этим логином получит отдельный аккаунт, а история работы и финансовые записи останутся за прежним сотрудником.
      </p>
      <Field label={<>Чтобы подтвердить, введите логин <b>{user.username}</b></>}>
        {(control) => <TextInput {...control} data-autofocus value={typed} autoComplete="off" spellCheck={false} disabled={remove.isPending} onChange={(event) => setTyped(event.target.value)} />}
      </Field>
      {problem && <Notice tone="danger" role="alert">{problem}</Notice>}
    </Modal>
  );
}

