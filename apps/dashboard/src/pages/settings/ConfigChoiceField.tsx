import { useConfigPages } from "@/api/adminConfig";
import { Button, Checkbox, Select } from "@agency_hub_core/ui";
import { CONFIG_MODE_CHOICES, configPageScope, selectedConfigPages, serializeConfigPages } from "./configurationChoices.js";

interface ConfigChoiceProps {
  configKey: string;
  label: string;
  value: string;
  disabled: boolean;
  invalid: boolean;
  isDraft: boolean;
  onChange: (value: string) => void;
}

export function ConfigChoiceField(props: ConfigChoiceProps) {
  const choices = CONFIG_MODE_CHOICES[props.configKey];
  if (!choices) return <ConfigPageChoices {...props} />;
  return (
    <Select
      aria-label={`${props.label} value`}
      aria-invalid={props.invalid}
      value={props.value}
      disabled={props.disabled}
      onChange={(event) => props.onChange(event.target.value)}
    >
      {!choices.some((entry) => entry.value === props.value) && <option value={props.value}>Текущее: {props.value}</option>}
      {choices.map((entry) => <option value={entry.value} key={entry.value}>{entry.label}</option>)}
    </Select>
  );
}

function ConfigPageChoices({ configKey, value, disabled, invalid, isDraft, onChange }: ConfigChoiceProps) {
  const query = useConfigPages();
  const scope = configPageScope(configKey)!;
  const labels = (query.data ?? []).filter((page) => page.platform === "fansly").map((page) => page.label).sort();
  const selected = selectedConfigPages(value, configKey, labels, isDraft);
  const includesFuturePages = scope.empty === "all" && !(isDraft && value === "")
    && value.split(",").every((entry) => entry.trim() === "");
  // Unknown/retired labels are retained until the owner deliberately removes them.
  const choices = [...new Set([...labels, ...selected])];
  const unavailable = !query.data || query.isError;
  return (
    <>
      <fieldset className="config-pages" disabled={disabled || unavailable} aria-invalid={invalid}>
        <legend>Выбранные страницы</legend>
        <div className="config-pages-list">
          {choices.map((label) => (
            <Checkbox
              key={label}
              checked={selected.includes(label)}
              onChange={(checked) => onChange(serializeConfigPages(configKey, checked ? [...selected, label] : selected.filter((entry) => entry !== label)))}
              label={<>{label}{query.data && !labels.includes(label) && <span className="text-ink-2"> · нет в текущем каталоге</span>}</>}
            />
          ))}
        </div>
        {query.isLoading && <p role="status">Загружаем страницы…</p>}
        {query.isError && <p role="alert" className="text-bad">Не удалось обновить каталог. Ваш выбор не потерян.</p>}
        {!unavailable && choices.length === 0 && <p>В каталоге нет страниц Fansly.</p>}
        {!unavailable && selected.length === 0 && (
          <p>{scope.none ? "Ни одной страницы: сохранение выключит эту проверку." : "Чтобы отключить функцию, используйте её переключатель. Для сохранения списка выберите хотя бы одну страницу."}</p>
        )}
        {includesFuturePages && (
          <p>{isDraft ? "Этот список разрешает" : "Сейчас разрешены"} все страницы, включая будущие. После выбора сохранится только конкретный список.</p>
        )}
      </fieldset>
      {query.isError && (
        <Button variant="ghost" size="sm" className="mt-2" disabled={disabled || query.isFetching} onClick={() => void query.refetch()}>Обновить каталог страниц</Button>
      )}
    </>
  );
}
