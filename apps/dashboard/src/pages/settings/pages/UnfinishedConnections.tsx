import { ChevronDown, Unplug } from "lucide-react";
import { useState, type ReactNode } from "react";
import { usePageBrowserDrafts } from "@/api/pageBrowserDrafts";
import { usePageBrowserProfiles } from "@/api/pageBrowserOnboarding";
import { ServerAdminCommand } from "@/components/shared/ServerAdminCommand";
import { Badge, Button, LinkButton, Menu, Notice, type Tone } from "@agency_hub_core/ui";
import { formatDateTime } from "@agency_hub_core/look/format";
import { browserDraftRoute, browserProfileRoute } from "@/lib/navigation";
import { browserStatusOf, onboardingChipOf } from "../../page-browser/pageBrowserOnboardingView.js";
import { draftChipOf } from "../../page-browser/proxyEntryView.js";
import { DeleteDraftConfirm } from "./PageConfirms.js";

function Connection({ name, note, status, children }: { name: string; note: string; status: { tone: Tone; label: string }; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-6 py-3">
      <div className="min-w-0 flex-[1_1_200px]">
        <p className="font-medium">{name}</p>
        <p className="text-14 text-ink-2">{note}</p>
      </div>
      <Badge tone={status.tone}>{status.label}</Badge>
      <div className="settings-actions">{children}</div>
    </li>
  );
}

/**
 * Fansly pages begun and not finished: drafts the server administrator has yet to
 * turn into a browser, and browsers no page has yet. Shown only when there is
 * something, or when the list did not come.
 */
export function UnfinishedConnections() {
  const profiles = usePageBrowserProfiles();
  const drafts = usePageBrowserDrafts();
  const [deleting, setDeleting] = useState<string | null>(null);
  const profileItems = profiles.data?.profiles ?? [];
  const draftItems = drafts.data?.drafts ?? [];
  const failed = (profiles.isError && !profiles.data) || (drafts.isError && !drafts.data);
  if (!failed && profileItems.length === 0 && draftItems.length === 0) return null;
  return (
    <details className="ui-card hub-proposals" open={failed || undefined}>
      <summary>
        <Unplug size={17} aria-hidden className="shrink-0 text-accent" /> Незавершённые подключения
        {profiles.data && drafts.data && <span className="hub-count">{profileItems.length + draftItems.length}</span>}
        <ChevronDown size={17} aria-hidden />
      </summary>
      {failed && (
        <div className="ui-card__body">
          <Notice
            tone="warning"
            role="alert"
            action={<Button size="sm" onClick={() => { void profiles.refetch(); void drafts.refetch(); }}>Повторить</Button>}
          >
            Список незавершённых подключений не загрузился.
          </Notice>
        </div>
      )}
      {(draftItems.length > 0 || profileItems.length > 0) && (
        <ul className="divide-y divide-line-soft border-t border-line-soft" aria-label="Незавершённые подключения">
          {draftItems.map((draft) => (
            <Connection
              key={draft.name}
              name={draft.name}
              note={draft.page !== null ? "Черновик, существующая страница" : "Черновик"}
              status={draftChipOf(draft)}
            >
              <LinkButton size="sm" to={browserDraftRoute(draft.name)}>Изменить</LinkButton>
              <Menu
                label={`Действия с черновиком ${draft.name}`}
                items={[{ label: "Удалить черновик", danger: true, onSelect: () => setDeleting(draft.name) }]}
              />
            </Connection>
          ))}
          {profileItems.map((profile) => (
            <Connection
              key={profile.profileId}
              name={profile.name}
              note={`${browserStatusOf(profile).label}, создан ${formatDateTime(profile.createdAt)}`}
              status={onboardingChipOf(profile)}
            >
              <LinkButton size="sm" to={browserProfileRoute(profile.profileId)}>Подключить</LinkButton>
              {/* As wide as a draft's menu: the buttons stand on one line. */}
              <span className="w-9" />
            </Connection>
          ))}
        </ul>
      )}
      {draftItems.length > 0 && (
        <div className="ui-card__foot block">
          <ServerAdminCommand
            text="Браузер по черновику создаёт администратор на рабочей машине: прокси и окружение вводить не нужно."
            command={draftItems.map((draft) => draft.command)}
          />
        </div>
      )}
      {deleting !== null && <DeleteDraftConfirm name={deleting} onClose={() => setDeleting(null)} />}
    </details>
  );
}
