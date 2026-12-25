import { useState } from "react";
import { Link } from "react-router";
import type { ConfigViewResponse } from "@agency_hub_core/contracts";
import { AI_SETTINGS_FEATURES, type AiSettingsFeature } from "@agency_hub_core/shared";
import { Card, Menu, Notice } from "@agency_hub_core/ui";
import { formatAiUsd } from "@agency_hub_core/look/format";
import { TUNING_KEYS, type TuningKind } from "./featureSettingPatch.js";
import { FeatureSettingWindow } from "./FeatureSettingWindow.js";
import { featureCeilings, FEATURE_BUTTONS, FOLLOWS_REPLY, tuningFeatureName, tuningKey, valueWord } from "./tuningView.js";

const KINDS = ["model", "effort", "window"] as const;
const KIND_WORD: Readonly<Record<TuningKind, string>> = { model: "модель", effort: "усилие", window: "окно" };
const UNREAD = <span className="ui-table__muted">—</span>;

/**
 * «Модель, усилие и окно»: a row per AI feature, what it runs on now. Each value
 * changes in its own window, one key, one request (design/screens/settings.md §4.4).
 */
export function FeatureTuningTable({ data, stale }: { data: ConfigViewResponse; stale: boolean }) {
  const [editing, setEditing] = useState<{ kind: TuningKind; feature: AiSettingsFeature } | null>(null);
  const keys = {
    model: tuningKey(data, "model", stale),
    effort: tuningKey(data, "effort", stale),
    window: tuningKey(data, "window", stale),
  };
  const ceilings = featureCeilings(data);
  const ownOf = (kind: TuningKind, feature: AiSettingsFeature) => keys[kind].values?.[feature];

  /** A model or an effort: its own, or Reply's for Fix, Hi and Voice, or the default. */
  function setting(kind: "model" | "effort", feature: AiSettingsFeature) {
    if (keys[kind].values === null) return UNREAD;
    const own = ownOf(kind, feature);
    if (own !== undefined) return valueWord(kind, own);
    const reply = FOLLOWS_REPLY.has(feature) ? ownOf(kind, "fast-reply") : undefined;
    if (reply !== undefined) return <>{valueWord(kind, reply)}<span className="settings-second">как у Reply</span></>;
    return <span className="ui-table__muted">По умолчанию</span>;
  }

  const blocks = KINDS.filter((kind) => keys[kind].blocked !== null);
  const pending = KINDS.some((kind) => keys[kind].item?.pendingApply);
  const editingItem = editing ? keys[editing.kind].item : undefined;

  return (
    <Card
      id="tuning"
      title="Модель, усилие и окно"
      description="Какая модель отвечает в каждой функции, сколько она думает и сколько сообщений читает."
      padding="none"
      footer={pending || blocks.length > 0 ? (
        <div className="settings-notices grow">
          {pending && <Notice>Сохранено. Ждём, пока настройку подхватят все части Hub, обычно до минуты.</Notice>}
          {blocks.length > 0 && (
            <Notice tone="warning" role="status">
              Править здесь сейчас нельзя: {[...new Set(blocks.map((kind) => keys[kind].blocked!.toLowerCase()))].join("; ")}.
              Значения видны во «Всех параметрах»:{" "}
              {blocks.map((kind, index) => (
                <span key={kind}>
                  <Link className="ui-link" to={`/system/dev#config-${TUNING_KEYS[kind]}`}>{KIND_WORD[kind]}</Link>
                  {index < blocks.length - 1 ? ", " : "."}
                </span>
              ))}
            </Notice>
          )}
        </div>
      ) : undefined}
    >
      <div className="ui-table-wrap">
        <table className="ui-table settings-tuning-table hub-records">
          <thead>
            <tr>
              <th>Функция</th>
              <th>Модель</th>
              <th>Усилие</th>
              <th className="ui-table__num">Окно, сообщений</th>
              <th className="ui-table__num">Потолок в день</th>
              <th><span className="sr-only">Действия</span></th>
            </tr>
          </thead>
          <tbody>
            {AI_SETTINGS_FEATURES.map((feature) => {
              const name = tuningFeatureName(feature);
              const ceiling = ceilings?.[feature];
              const item = (kind: TuningKind, label: string) => ({
                label,
                disabled: keys[kind].blocked !== null,
                note: keys[kind].blocked ?? undefined,
                onSelect: () => setEditing({ kind, feature }),
              });
              return (
                <tr key={feature}>
                  <td>
                    <div className="font-medium">{name}</div>
                    <div className="settings-second">{FEATURE_BUTTONS[feature]}</div>
                  </td>
                  <td data-field="Модель">{setting("model", feature)}</td>
                  <td data-field="Усилие">{setting("effort", feature)}</td>
                  <td data-field="Окно, сообщений" className="ui-table__num">
                    {keys.window.values === null
                      ? UNREAD
                      : ownOf("window", feature) ?? <span className="ui-table__muted whitespace-normal">Как просит расширение</span>}
                  </td>
                  <td data-field="Потолок в день" className="ui-table__num">
                    {ceilings === null ? UNREAD : ceiling === undefined ? <span className="ui-table__muted">нет</span> : formatAiUsd(ceiling)}
                  </td>
                  <td data-cell="action">
                    <div className="settings-actions">
                      <Menu
                        label={`Настройки: ${name}`}
                        items={[item("model", "Изменить модель"), item("effort", "Изменить усилие"), item("window", "Изменить окно")]}
                      />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {editing && editingItem && (
        <FeatureSettingWindow
          kind={editing.kind}
          feature={editing.feature}
          item={editingItem}
          followers={[...FOLLOWS_REPLY].filter((feature) => ownOf(editing.kind, feature) === undefined)}
          onClose={() => setEditing(null)}
        />
      )}
    </Card>
  );
}
