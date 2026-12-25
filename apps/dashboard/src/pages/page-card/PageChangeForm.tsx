import { useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { PageChangeDesired, PageManageState } from "@agency_hub_core/contracts";
import { usePreparePageChange } from "@/api/page-changes";
import { Button, Checkbox, Field, IconButton, Notice, Select, Textarea, TextInput, toast } from "@agency_hub_core/ui";
import { KIND_LABEL, KIND_ORDER, shortPost, triggerLabel, writeError } from "./pageManageWords.js";
import type { Names } from "./PageChangeSets.js";

type Facts = PageManageState["state"];
type Kind = PageChangeDesired["kind"];

/** What the form starts from: a kind and, for some, the rule, tier or wall to change («Изменить» on the page's face). */
export interface EditRequest { kind: Kind; id: string | null; nonce: number }

interface Values {
  kind: Kind;
  displayName: string;
  about: string;
  tags: string;
  /** "" — a new automated message. */
  ruleId: string;
  triggerType: "0" | "3" | "15";
  /** "" — any tier. */
  tierFilter: string;
  delaySeconds: string;
  cooldownSeconds: string;
  content: string;
  tierId: string;
  tierName: string;
  tierColor: string;
  tierBenefits: string;
  tierOrder: string[];
  /** "" — a new wall. */
  wallId: string;
  wallName: string;
  wallHidden: boolean;
  wallOrder: string[];
  pinsWall: string;
  pinsPosts: string;
}

const byPos = <T extends { id: string; pos: number | null }>(items: readonly T[]) => [...items].sort((a, b) => (a.pos ?? Number.MAX_SAFE_INTEGER) - (b.pos ?? Number.MAX_SAFE_INTEGER)).map((item) => item.id);
export const pinsOf = (facts: Facts, wallId: string) => facts.pins.filter((pin) => pin.wallId === wallId).sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((pin) => pin.postId);
const trigger = (value: number | null): Values["triggerType"] => (value === 3 ? "3" : value === 15 ? "15" : "0");

/** The form's fields as the page shows the thing now. `id` null: the first one Hub may change; "": a new rule or wall. */
function valuesFor(facts: Facts, kind: Kind, id: string | null): Values {
  const editableRule = facts.automatedMessages.find((rule) => [0, 3, 15].includes(rule.triggerType ?? -1));
  const rule = kind === "automated_message" ? (id === null ? editableRule : facts.automatedMessages.find((item) => item.id === id)) ?? null : null;
  const tier = (kind === "tier" && id !== null ? facts.tiers.find((item) => item.id === id) : undefined) ?? facts.tiers.find((item) => item.active) ?? null;
  const wall = kind === "wall" ? (id === null ? facts.walls.find((item) => !item.main) : facts.walls.find((item) => item.id === id)) ?? null : null;
  const mainWall = facts.walls.find((item) => item.main) ?? facts.walls[0] ?? null;
  const pinsWall = kind === "pins" && id !== null ? id : mainWall?.id ?? "";
  return {
    kind,
    displayName: facts.displayName ?? "",
    about: facts.about ?? "",
    tags: facts.tags.map((tag) => tag.tag).join(", "),
    ruleId: rule?.id ?? "",
    triggerType: rule ? trigger(rule.triggerType) : "3",
    tierFilter: rule?.tierId ?? "",
    delaySeconds: String(rule?.delaySeconds ?? 0),
    cooldownSeconds: String(rule?.cooldownSeconds ?? 0),
    content: rule?.content ?? "",
    tierId: tier?.id ?? "",
    tierName: tier?.name ?? "",
    tierColor: tier?.color ?? "#2699F7",
    tierBenefits: (tier?.benefits ?? []).join("\n"),
    tierOrder: byPos(facts.tiers),
    wallId: wall?.id ?? "",
    wallName: wall?.name ?? "",
    wallHidden: wall?.hidden ?? false,
    wallOrder: byPos(facts.walls),
    pinsWall,
    pinsPosts: pinsOf(facts, pinsWall).join("\n"),
  };
}

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
const wholeNumber = (text: string, max: number): number | null => (/^\d+$/.test(text.trim()) && Number(text) <= max ? Number(text) : null);

/** The wanted state from the fields, or what is wrong with them. */
function desiredOf(values: Values): { desired: PageChangeDesired } | { error: string } {
  switch (values.kind) {
    case "display_name": {
      const displayName = values.displayName.trim();
      if (displayName === "" || displayName.length > 64) return { error: "Имя: от 1 до 64 знаков." };
      return { desired: { kind: "display_name", displayName } };
    }
    case "bio":
      if (values.about.length > 2000) return { error: "Описание: не больше 2000 знаков." };
      return { desired: { kind: "bio", about: values.about } };
    case "tags": {
      const tags = values.tags.split(/[,\n]/).map((tag) => tag.trim().replace(/^#+/, "").trim()).filter((tag) => tag !== "");
      if (tags.length > 30) return { error: "Тегов не больше 30." };
      if (tags.some((tag) => tag.length > 64)) return { error: "Тег: не длиннее 64 знаков." };
      return { desired: { kind: "tags", tags } };
    }
    case "automated_message": {
      const delaySeconds = wholeNumber(values.delaySeconds, 1800);
      const cooldownSeconds = wholeNumber(values.cooldownSeconds, 604_800);
      if (delaySeconds === null) return { error: "Задержка: целое число секунд, от 0 до 1800." };
      if (cooldownSeconds === null) return { error: "«Не чаще раза в»: целое число секунд, от 0 до 604 800 (неделя)." };
      if (values.content.trim() === "" || values.content.length > 5000) return { error: "Текст: от 1 до 5000 знаков." };
      const triggerType = Number(values.triggerType) as 0 | 3 | 15;
      return {
        desired: {
          kind: "automated_message", ruleId: values.ruleId === "" ? null : values.ruleId, triggerType,
          tierId: triggerType === 15 && values.tierFilter !== "" ? values.tierFilter : null,
          delaySeconds, cooldownSeconds, content: values.content,
        },
      };
    }
    case "tier": {
      const name = values.tierName.trim();
      const benefits = lines(values.tierBenefits);
      if (values.tierId === "") return { error: "Выберите тир." };
      if (name === "" || name.length > 120) return { error: "Название тира: от 1 до 120 знаков." };
      if (!/^#[0-9A-Fa-f]{6}$/.test(values.tierColor)) return { error: "Цвет: #RRGGBB." };
      if (benefits.length > 20 || benefits.some((benefit) => benefit.length > 300)) return { error: "Преимуществ не больше 20, каждое до 300 знаков." };
      return { desired: { kind: "tier", tierId: values.tierId, name, color: values.tierColor, benefits } };
    }
    case "tier_order":
      return { desired: { kind: "tier_order", tierIds: values.tierOrder } };
    case "wall": {
      const name = values.wallName.trim();
      if (name === "" || name.length > 32) return { error: "Название стены: от 1 до 32 знаков." };
      return { desired: { kind: "wall", wallId: values.wallId === "" ? null : values.wallId, name, hidden: values.wallHidden } };
    }
    case "wall_order":
      return { desired: { kind: "wall_order", wallIds: values.wallOrder } };
    case "pins": {
      const postIds = lines(values.pinsPosts);
      if (values.pinsWall === "") return { error: "Выберите стену." };
      if (postIds.some((postId) => !/^\d{1,30}$/.test(postId))) return { error: "Посты: номера из цифр, по одному в строке." };
      if (postIds.length > 10) return { error: "Закрепить можно не больше 10 постов." };
      return { desired: { kind: "pins", wallId: values.pinsWall, postIds } };
    }
  }
}

/** An order changed by ↑ and ↓. */
function OrderEditor({ ids, name, onChange, label }: { ids: string[]; name: (id: string) => ReactNode; onChange: (ids: string[]) => void; label: string }) {
  const move = (from: number, to: number) => {
    const next = [...ids];
    [next[from], next[to]] = [next[to]!, next[from]!];
    onChange(next);
  };
  return (
    <div className="ui-field">
      <span className="ui-field__label">{label}</span>
      <ol className="pm-order-editor" aria-label={label}>
        {ids.map((id, index) => (
          <li key={id}>
            <span className="w-5 text-ink-3 tabular-nums">{index + 1}</span>
            <span className="min-w-0 flex-1">{name(id)}</span>
            <IconButton
              icon={ArrowUp}
              label={`Выше: ${index + 1}`}
              variant="secondary"
              size="sm"
              disabled={index === 0}
              onClick={() => move(index, index - 1)}
            />
            <IconButton
              icon={ArrowDown}
              label={`Ниже: ${index + 1}`}
              variant="secondary"
              size="sm"
              disabled={index === ids.length - 1}
              onClick={() => move(index, index + 1)}
            />
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * «Изменить страницу»: one change of the page's face, its wanted state filled in from what Hub knows now. «Подготовить»
 * makes a draft set (nothing is sent): Hub checks it against the page and the model's forbidden words first.
 */
export function PageChangeForm({ pageLabel, facts, names, request, canPrepare, onPrepared }: {
  pageLabel: string;
  facts: Facts;
  names: Names;
  request: EditRequest;
  canPrepare: boolean;
  onPrepared: () => void;
}) {
  const prepare = usePreparePageChange(pageLabel);
  const [values, setValues] = useState<Values>(() => valuesFor(facts, request.kind, request.id));
  const [reason, setReason] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const set = <K extends keyof Values>(key: K, value: Values[K]) => { setValues((current) => ({ ...current, [key]: value })); setInvalid(null); prepare.reset(); };
  const pick = (kind: Kind, id: string | null) => { setValues(valuesFor(facts, kind, id)); setInvalid(null); prepare.reset(); };
  const error = prepare.error ? writeError(prepare.error) : null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const built = desiredOf(values);
    if ("error" in built) { setInvalid(built.error); return; }
    if (reason.trim().length < 3) { setInvalid("Напишите, зачем это: хотя бы пару слов."); return; }
    try {
      const prepared = await prepare.mutateAsync({ changes: [built.desired], reason: reason.trim(), idempotencyKey: crypto.randomUUID() });
      toast.success(`Набор #${prepared.id} готов: проверьте и утвердите`);
      setReason("");
      onPrepared();
    } catch {
      // Hub's refusal is shown under the form.
    }
  }

  return (
    <section id="pm-form" className="ui-card" aria-labelledby="pm-form-title">
      <div className="ui-card__head">
        <div>
          <h2 id="pm-form-title" className="ui-card__title">Изменить страницу</h2>
          <p className="ui-card__desc">Ничего не уходит на Fansly, пока набор не утверждён.</p>
        </div>
      </div>
      <form className="ui-card__body pm-form" onSubmit={(event) => void submit(event)}>
        <Field label="Что меняем">
          {(control) => (
            <Select {...control} className="max-w-90" value={values.kind} onChange={(event) => pick(event.target.value as Kind, null)}>
              {KIND_ORDER.map((kind) => <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>)}
            </Select>
          )}
        </Field>

        {values.kind === "display_name" && (
          <Field label="Имя" hint={facts.displayName ? `Сейчас: ${facts.displayName}` : undefined}>
            {(control) => (
              <TextInput
                {...control}
                className="max-w-90"
                value={values.displayName}
                maxLength={64}
                onChange={(event) => set("displayName", event.target.value)}
              />
            )}
          </Field>
        )}

        {values.kind === "bio" && (
          <Field label="Описание">
            {(control) => <Textarea {...control} rows={5} value={values.about} maxLength={2000} onChange={(event) => set("about", event.target.value)} />}
          </Field>
        )}

        {values.kind === "tags" && (
          <Field label="Теги — весь список, как должен быть" hint="Через запятую или с новой строки, без #. До 30.">
            {(control) => <Textarea {...control} rows={3} value={values.tags} onChange={(event) => set("tags", event.target.value)} />}
          </Field>
        )}

        {values.kind === "automated_message" && (
          <>
            <Field label="Автосообщение">
              {(control) => (
                <Select {...control} value={values.ruleId} onChange={(event) => pick("automated_message", event.target.value)}>
                  {facts.automatedMessages.map((rule) => (
                    <option key={rule.id} value={rule.id}>
                      {triggerLabel(rule.triggerType)}{rule.tierId ? ` · ${names.tier(rule.tierId)}` : ""} — {(rule.content ?? "").slice(0, 48)}{rule.attachments > 0 ? " (вложения сохранятся)" : ""}
                    </option>
                  ))}
                  <option value="">+ Новое автосообщение</option>
                </Select>
              )}
            </Field>
            <div className="pm-grid">
              <Field label="Когда">
                {(control) => (
                  <Select
                    {...control}
                    value={values.triggerType}
                    onChange={(event) => set("triggerType", event.target.value as Values["triggerType"])}
                  >
                    <option value="3">{triggerLabel(3)}</option>
                    <option value="15">{triggerLabel(15)}</option>
                    <option value="0">{triggerLabel(0)}</option>
                  </Select>
                )}
              </Field>
              {values.triggerType === "15" && (
                <Field label="Тир">
                  {(control) => (
                    <Select {...control} value={values.tierFilter} onChange={(event) => set("tierFilter", event.target.value)}>
                      <option value="">Любой</option>
                      {facts.tiers.filter((tier) => tier.active).map((tier) => <option key={tier.id} value={tier.id}>{tier.name ?? tier.id}</option>)}
                    </Select>
                  )}
                </Field>
              )}
              <Field label="Задержка, с">
                {(control) => <TextInput {...control} inputMode="numeric" value={values.delaySeconds} onChange={(event) => set("delaySeconds", event.target.value)} />}
              </Field>
              <Field label="Не чаще раза в, с">
                {(control) => (
                  <TextInput
                    {...control}
                    inputMode="numeric"
                    value={values.cooldownSeconds}
                    onChange={(event) => set("cooldownSeconds", event.target.value)}
                  />
                )}
              </Field>
            </div>
            <Field label="Текст">
              {(control) => <Textarea {...control} rows={4} value={values.content} maxLength={5000} onChange={(event) => set("content", event.target.value)} />}
            </Field>
          </>
        )}

        {values.kind === "tier" && (
          <>
            <Field label="Тир">
              {(control) => (
                <Select {...control} className="max-w-90" value={values.tierId} onChange={(event) => pick("tier", event.target.value)}>
                  {facts.tiers.map((tier) => <option key={tier.id} value={tier.id} disabled={!tier.active}>{tier.name ?? tier.id}{tier.active ? "" : " (не продаётся: не меняется)"}</option>)}
                </Select>
              )}
            </Field>
            <div className="pm-grid">
              <Field label="Название">
                {(control) => <TextInput {...control} value={values.tierName} maxLength={120} onChange={(event) => set("tierName", event.target.value)} />}
              </Field>
              <Field label="Цвет">
                {(control) => (
                  <span className="pm-color">
                    <input
                      type="color"
                      aria-label="Цвет тира"
                      value={/^#[0-9A-Fa-f]{6}$/.test(values.tierColor) ? values.tierColor : "#000000"}
                      onChange={(event) => set("tierColor", event.target.value.toUpperCase())}
                    />
                    <TextInput {...control} value={values.tierColor} maxLength={7} onChange={(event) => set("tierColor", event.target.value)} />
                  </span>
                )}
              </Field>
            </div>
            <Field label="Преимущества" hint="По одному в строке. Цены и планы тира Hub не меняет.">
              {(control) => <Textarea {...control} rows={4} value={values.tierBenefits} onChange={(event) => set("tierBenefits", event.target.value)} />}
            </Field>
          </>
        )}

        {values.kind === "tier_order" && (
          <OrderEditor label="Порядок тиров" ids={values.tierOrder} name={names.tier} onChange={(ids) => set("tierOrder", ids)} />
        )}

        {values.kind === "wall" && (
          <>
            <Field label="Стена">
              {(control) => (
                <Select {...control} className="max-w-90" value={values.wallId} onChange={(event) => pick("wall", event.target.value)}>
                  {facts.walls.map((wall) => <option key={wall.id} value={wall.id} disabled={wall.main}>{wall.name ?? wall.id}{wall.main ? " (главная: не меняется)" : ""}</option>)}
                  <option value="">+ Новая стена</option>
                </Select>
              )}
            </Field>
            <Field label="Название">
              {(control) => (
                <TextInput
                  {...control}
                  className="max-w-90"
                  value={values.wallName}
                  maxLength={32}
                  onChange={(event) => set("wallName", event.target.value)}
                />
              )}
            </Field>
            <Checkbox label="Скрыта от фанов" checked={values.wallHidden} onChange={(hidden) => set("wallHidden", hidden)} />
          </>
        )}

        {values.kind === "wall_order" && (
          <OrderEditor label="Порядок стен" ids={values.wallOrder} name={names.wall} onChange={(ids) => set("wallOrder", ids)} />
        )}

        {values.kind === "pins" && (
          <>
            <Field label="Стена">
              {(control) => (
                <Select {...control} className="max-w-90" value={values.pinsWall} onChange={(event) => pick("pins", event.target.value)}>
                  {facts.walls.map((wall) => <option key={wall.id} value={wall.id}>{wall.name ?? wall.id}</option>)}
                </Select>
              )}
            </Field>
            <Field
              label="Закреплённые посты — сверху вниз"
              hint={`Номера постов, по одному в строке, до 10. Сейчас: ${pinsOf(facts, values.pinsWall).map(shortPost).join(", ") || "ничего"}.`}
            >
              {(control) => <Textarea {...control} className="font-mono" rows={4} value={values.pinsPosts} onChange={(event) => set("pinsPosts", event.target.value)} />}
            </Field>
          </>
        )}

        <Field label="Зачем">
          {(control) => (
            <Textarea
              {...control}
              rows={2}
              value={reason}
              maxLength={500}
              placeholder="пару слов: зачем это"
              onChange={(event) => { setReason(event.target.value); setInvalid(null); }}
            />
          )}
        </Field>

        {invalid && <p className="ui-field__error" role="alert">{invalid}</p>}
        {error && <Notice tone="danger" role="alert" title={error.text}>{error.detail}</Notice>}
        {!canPrepare && <Notice tone="off">Управление этой страницей выключено: включите его вверху, чтобы готовить изменения.</Notice>}

        <Button variant="primary" type="submit" className="justify-self-start" loading={prepare.isPending} disabled={!canPrepare}>
          {prepare.isPending ? "Готовим…" : "Подготовить"}
        </Button>
      </form>
    </section>
  );
}
