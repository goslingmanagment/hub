import { useMemo } from "react";
import { useParams } from "react-router";
import type { PageProfileResponse, PageSettingsResponse } from "@agency_hub_core/contracts";
import { usePageProfile } from "@/api/page-profile";
import { usePageSettings } from "@/api/page-settings";
import { DayChart } from "@/components/creator-stats/DayChart";
import { Disclosure, ErrorState, KeyValue, LinkButton, Skeleton, SkeletonText, StatusBadge, TableSkeleton } from "@agency_hub_core/ui";
import { COLLECTION_STATUS } from "@agency_hub_core/ui/statusWords";
import { ChartTable } from "@agency_hub_core/ui/console/charts/ChartTable";
import { useDashboardShell } from "@/components/layout/DashboardShellContext";
import { Stat, StatGrid, StatGridSkeleton } from "@/components/ui/StatGrid";
import { SectionIndex } from "@/components/ui/SectionIndex";
import { formatAgo, formatBusinessDateShort, formatCount, formatDate, formatMills, formatUpdated } from "@agency_hub_core/look/format";
import { buildPageSectionRoute, decodeRouteSegment } from "@/lib/navigation";
import { accountChanges, SOCIAL_PROVIDERS, socialLabel } from "./accountChanges.js";
import { fanslySettingWords, SETTING_ROUTES } from "./fanslySettingWords.js";
import { usePageCollection } from "./usePageCollection.js";

type Profile = PageProfileResponse;
type Version = NonNullable<Profile["current"]>;
type Day = Profile["daily"][number];

const DAYS = 180;

function day(iso: string | null): string {
  return iso ? formatDate(iso, { includeYear: true }) : "—";
}

function count(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : formatCount(value);
}

/** The balance in hold, in mills as Fansly serves it; no number — null. */
function pendingBalance(settings: PageSettingsResponse | undefined): number | null {
  const body = settings?.routes.find((row) => row.route === "earnings.overview")?.current.body;
  if (typeof body !== "object" || body === null) return null;
  const value = (body as { pendingBalance?: unknown }).pendingBalance;
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

/**
 * «Аккаунт на Fansly»: how the page looks and is set up on Fansly and what changed.
 * Reads only: its name, bio, tags, automated messages, tiers, walls and pins are changed
 * on «Управление страницей» (`/settings/pages/:label/manage`), the rest on Fansly itself (§9.4).
 */
export function AccountPage() {
  const { pageLabel = "" } = useParams<{ pageLabel: string }>();
  const label = decodeRouteSegment(pageLabel);
  const { findPageByLabel } = useDashboardShell();
  const page = findPageByLabel(label);
  const profile = usePageProfile(label, DAYS);
  const settings = usePageSettings(label);
  const changes = useMemo(() => accountChanges(profile.data, settings.data), [profile.data, settings.data]);
  if (!page) return null;

  return (
    <div className="stack">
      <SectionIndex label="К разделу аккаунта" items={[
        { id: "summary-collection", label: "Вход и сбор" },
        { id: "account-looks-title", label: "Профиль" },
        { id: "fansly-settings", label: "Настройки Fansly" },
        { id: "account-changes-title", label: "История изменений" },
      ]} />
      <AccountCollection pageLabel={page.label} updatedAt={page.lastLightSyncAt} />
      <CountersBlock profile={profile} settings={settings} />
      <LooksBlock query={profile} />
      <SettingsBlock query={settings} />
      <ChangesBlock
        profile={profile.data}
        settings={settings.data}
        changes={changes}
        loading={profile.isPending || settings.isPending}
        failed={profile.isError && settings.isError}
        retry={() => { void profile.refetch(); void settings.refetch(); }}
      />
    </div>
  );
}

/** «Вход и сбор»: the word, why, and the owner's way to fix it. */
function AccountCollection({ pageLabel, updatedAt }: { pageLabel: string; updatedAt: string | null }) {
  const { word, reason } = usePageCollection(pageLabel);
  const note = word === COLLECTION_STATUS.healthy ? updatedAt && formatUpdated(updatedAt) : reason;
  return (
    <section id="summary-collection" className="ui-card" aria-labelledby="summary-collection-title">
      <h2 id="summary-collection-title" className="sr-only">Вход и сбор</h2>
      <div className="ui-card__body flex flex-wrap items-center justify-between gap-4 py-3.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <strong>Сбор данных</strong>
          {word === null ? <Skeleton width={96} /> : <StatusBadge status={word} />}
          {note && <span className="cell-sub">{note}</span>}
        </div>
        {word === COLLECTION_STATUS.requiresAction && (
          <LinkButton size="sm" to={buildPageSectionRoute(pageLabel, "browser-login")}>Войти в Fansly</LinkButton>
        )}
      </div>
    </section>
  );
}

function LooksBlock({ query }: { query: ReturnType<typeof usePageProfile> }) {
  const current = query.data?.current ?? null;
  return (
    <section className="ui-card" aria-labelledby="account-looks-title">
      <div className="ui-card__head">
        <div>
          <h2 id="account-looks-title" className="ui-card__title">Профиль на Fansly</h2>
          <p className="ui-card__desc">
            {current ? `Проверено ${formatAgo(current.lastSeenAt)}. Читается раз в час.` : "Проверяем раз в час."}
          </p>
        </div>
      </div>
      {!query.data ? (
        <div className="ui-card__body">{query.isError ? <ErrorState onRetry={query.refetch} /> : <SkeletonText />}</div>
      ) : current === null ? (
        <div className="ui-card__body"><p className="text-14 text-ink-2">Профиль ещё не прочитан. Он появится после ближайшего часового опроса страницы.</p></div>
      ) : (
        <>
          <div className="ui-card__body account-looks">
            <KeyValue items={[
              { label: "Имя", value: current.displayName },
              { label: "Ник", value: current.username && `@${current.username}` },
              { label: "Локация", value: current.location || <span className="text-ink-3">не указана</span> },
              { label: "Соцсети", value: current.socials.length === 0 ? <span className="text-ink-3">не указаны</span> : (
                <ul className="space-y-0.5">
                  {current.socials.map((social) => {
                    const url = SOCIAL_PROVIDERS[social.providerId]?.url?.(social.handle);
                    return (
                      <li key={`${social.providerId}:${social.handle}`}>
                        {socialLabel(social.providerId)}: {url ? <a className="ui-link" href={url} target="_blank" rel="noreferrer">{social.handle}</a> : social.handle}
                      </li>
                    );
                  })}
                </ul>
              ) },
              { label: "Описание", value: current.about ? <span className="whitespace-pre-wrap">{current.about}</span> : <span className="text-ink-3">пусто</span> },
            ]} />
            <div>
              <h3 className="card-subtitle">Бейджи</h3>
              {current.badges.length === 0 ? <p className="text-14 text-ink-2">Бейджей на профиле нет.</p> : (
                <ul className="grid gap-3">
                  {[...current.badges].reverse().map((badge) => (
                    <li key={badge.badgeRef}>
                      <p className="font-medium">
                        {badge.title ?? "Бейдж"}
                        {badge.awardedAt && <span className="cell-sub">, {day(badge.awardedAt)}</span>}
                      </p>
                      {badge.description && <p className="cell-sub">{badge.description}</p>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          <Walls profile={current} />
        </>
      )}
    </section>
  );
}

function Walls({ profile }: { profile: Version }) {
  const known = new Set(profile.walls.map((wall) => wall.wallRef));
  const outside = profile.pinnedPosts.filter((pin) => pin.wallRef === null || !known.has(pin.wallRef)).length;
  return (
    <div className="card-part">
      <h3 className="card-subtitle">Стены и закреплённые посты</h3>
      {profile.walls.length === 0 ? <p className="text-14 text-ink-2">Стен Fansly не прислал.</p> : (
        <div className="ui-table-wrap">
          <table className="ui-table ui-table--top hub-records">
            <thead><tr><th scope="col">Стена</th><th scope="col">Видна</th><th scope="col">Закреплено</th></tr></thead>
            <tbody>
              {profile.walls.map((wall) => {
                const pins = profile.pinnedPosts.filter((pin) => pin.wallRef === wall.wallRef);
                const marks = [wall.mainWall ? "главная" : null, wall.defaultWall ? "по умолчанию" : null].filter(Boolean).join(", ");
                return (
                  <tr key={wall.wallRef}>
                    <td>
                      <div>{wall.name ?? "без названия"}{marks && <span className="cell-sub"> · {marks}</span>}</div>
                      {wall.description && <div className="cell-sub">{wall.description}</div>}
                    </td>
                    <td data-field="Видна">{wall.private ? "скрыта" : "всем"}</td>
                    <td data-field="Закреплено">
                      {pins.length === 0 ? <span className="text-ink-3">—</span> : (
                        <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
                          {pins.map((pin) => (
                            <a key={pin.postRef} className="ui-link" href={`https://fansly.com/post/${pin.postRef}`} target="_blank" rel="noreferrer">
                              пост{pin.pinnedAt ? ` от ${day(pin.pinnedAt)}` : ""}
                            </a>
                          ))}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {outside > 0 && <p className="text-14 text-ink-2 mt-3">Закреплено вне этих стен: {outside}</p>}
    </div>
  );
}

function CountersBlock({ profile, settings }: { profile: ReturnType<typeof usePageProfile>; settings: ReturnType<typeof usePageSettings> }) {
  const daily = profile.data?.daily ?? [];
  const last: Day | null = daily.at(-1) ?? null;
  const hold = pendingBalance(settings.data);
  if (!profile.data) return profile.isError ? <ErrorState onRetry={profile.refetch} /> : <StatGridSkeleton count={4} />;
  if (last === null) return <p className="text-14 text-ink-2">Счётчиков пока нет.</p>;
  const stream = last.streamStatus === null ? "канала нет" : last.streamStatus === 2 ? "в эфире" : "не в эфире";
  const rows = daily.map((row) => ({ bucketStart: row.day, followers: row.followers, subscribers: row.subscribers, postLikes: row.postLikes, mediaLikes: row.mediaLikes }));
  return (
    <section className="ui-card account-counters" aria-label="Баланс и счётчики">
      <StatGrid className="hub-inside">
        <Stat label="Баланс к выводу" value={last.earningsBalanceMills === null ? "—" : formatMills(last.earningsBalanceMills)} />
        <Stat label="Баланс в холде" value={hold === null ? "—" : formatMills(hold)} meta={settings.isError && !settings.data ? "Hub не ответил" : undefined} />
        <Stat label="Фолловеры" value={count(last.followers)} />
        <Stat label="Подписчики Fansly" value={count(last.subscribers)} />
      </StatGrid>
      <dl className="account-line">
        <div><dt>Лайки постов</dt><dd>{count(last.postLikes)}</dd></div>
        <div><dt>Лайки медиа</dt><dd>{count(last.mediaLikes)}</dd></div>
        <div><dt>Фото · видео · наборы</dt><dd>{count(last.images)} · {count(last.videos)} · {count(last.bundles)}</dd></div>
        <div><dt>Истории сейчас</dt><dd>{count(last.stories)}</dd></div>
        <div><dt>Эфир</dt><dd>{stream}</dd></div>
      </dl>
      <p className="text-14 text-ink-2">Последнее значение за день, по данным Fansly. В доход на Главной баланс не входит.</p>
      <Disclosure summary={`Как менялось за ${DAYS} дней`} lazy>
        <div className="mt-2 mb-4 grid gap-6 md:grid-cols-2">
          <div>
            <h3 className="card-subtitle">Фолловеры</h3>
            <DayChart rows={rows} series={[{ key: "followers", label: "Фолловеры", color: "var(--ui-series-1)" }]} height={200} />
          </div>
          <div>
            <h3 className="card-subtitle">Подписчики</h3>
            <DayChart rows={rows} series={[{ key: "subscribers", label: "Подписчики", color: "var(--ui-series-1)" }]} height={200} />
          </div>
          <div className="md:col-span-2">
            <h3 className="card-subtitle">Лайки</h3>
            <DayChart
              rows={rows}
              series={[
                { key: "postLikes", label: "Лайки постов", color: "var(--ui-series-1)" },
                { key: "mediaLikes", label: "Лайки медиа", color: "var(--ui-series-2)" },
              ]}
              height={200}
            />
          </div>
        </div>
        <ChartTable
          rows={[...daily].reverse()}
          rowKey={(row) => row.day}
          caption="Счётчики по дням"
          columns={[
            { key: "day", label: "День", value: (row) => formatBusinessDateShort(row.day) },
            { key: "followers", label: "Фолловеры", num: true, value: (row) => count(row.followers) },
            { key: "subscribers", label: "Подписчики", num: true, value: (row) => count(row.subscribers) },
            { key: "postLikes", label: "Лайки постов", num: true, value: (row) => count(row.postLikes) },
            { key: "mediaLikes", label: "Лайки медиа", num: true, value: (row) => count(row.mediaLikes) },
          ]}
        />
      </Disclosure>
    </section>
  );
}

function SettingsBlock({ query }: { query: ReturnType<typeof usePageSettings> }) {
  const routes = query.data?.routes ?? [];
  const byRoute = new Map(routes.map((row) => [row.route, row]));
  const checked = routes.reduce<string | null>((newest, row) => (newest === null || row.current.lastSeenAt > newest ? row.current.lastSeenAt : newest), null);
  return (
    <section id="fansly-settings" className="ui-card" aria-labelledby="fansly-settings-title">
      <div className="ui-card__head">
        <div>
          <h2 id="fansly-settings-title" className="ui-card__title">Настройки Fansly</h2>
          <p className="ui-card__desc">{checked ? `Проверено ${formatAgo(checked)}. Читается раз в сутки.` : "Проверяем раз в сутки."}</p>
        </div>
      </div>
      {!query.data ? (
        query.isError ? <div className="ui-card__body"><ErrorState onRetry={query.refetch} /></div> : <TableSkeleton rows={6} columns={3} />
      ) : routes.length === 0 ? (
        <div className="ui-card__body"><p className="text-14 text-ink-2">Настройки ещё не прочитаны: Hub читает их раз в сутки.</p></div>
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-table ui-table--top hub-records">
            <thead><tr><th scope="col">Что</th><th scope="col">Сейчас</th><th scope="col">С какого дня</th></tr></thead>
            <tbody>
              {SETTING_ROUTES.map(({ route, label }) => {
                const row = byRoute.get(route);
                return (
                  <tr key={route}>
                    <td className="font-medium md:w-65">{label}</td>
                    <td data-field="Сейчас">{row ? fanslySettingWords(row.current.summary) : <span className="text-ink-3">ещё не прочитано</span>}</td>
                    <td data-field="С какого дня" className="whitespace-nowrap text-ink-2">{row ? day(row.current.firstSeenAt) : ""}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ChangesBlock({ profile, settings, changes, loading, failed, retry }: {
  profile: Profile | undefined;
  settings: PageSettingsResponse | undefined;
  changes: ReturnType<typeof accountChanges>;
  loading: boolean;
  failed: boolean;
  retry: () => void;
}) {
  const profileSince = profile?.versions[0]?.firstSeenAt ?? null;
  const settingsSince = (settings?.routes ?? []).flatMap((row) => [row.current.firstSeenAt, ...row.earlier.map((item) => item.firstSeenAt)]).sort()[0] ?? null;
  const since = [profileSince ? `в профиле с ${day(profileSince)}` : null, settingsSince ? `в настройках с ${day(settingsSince)}` : null].filter(Boolean).join(" и ");
  return (
    <section className="ui-card" aria-labelledby="account-changes-title">
      <div className="ui-card__head">
        <div>
          <h2 id="account-changes-title" className="ui-card__title">История изменений</h2>
          {since && <p className="ui-card__desc">Что менялось {since}</p>}
        </div>
      </div>
      <div className="ui-card__body">
        {loading ? <SkeletonText /> : failed ? <ErrorState onRetry={retry} /> : changes.length === 0 ? (
          <p className="text-14 text-ink-2">С тех пор ничего не менялось.</p>
        ) : (
          <ol className="grid max-w-190 gap-4">
            {changes.map((entry) => (
              <li key={entry.at}>
                <p className="cell-sub font-medium">{day(entry.at)}</p>
                <ul className="mt-1 list-disc pl-4 marker:text-ink-3">{entry.changes.map((change, index) => <li key={index}>{change}</li>)}</ul>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
