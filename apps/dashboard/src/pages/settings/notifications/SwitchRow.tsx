import type { ReactNode } from "react";
import { Switch } from "@agency_hub_core/ui";

/** A setting that is on or off: its name, what it does, its state in words and the switch. */
export function SwitchRow({ title, hint, label = title, words = ["Включены", "Выключены"], checked, disabled, onChange, children }: {
  title: string;
  hint: string;
  /** The switch's own name, when the title alone does not say what it switches. */
  label?: string;
  /** The state in words: on, off. */
  words?: readonly [string, string];
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  /** Another control of the same setting, before the switch. */
  children?: ReactNode;
}) {
  return (
    <div className="switch-row settings-switch-row">
      <div className="switch-text">
        <span className="font-medium">{title}</span>
        <small>{hint}</small>
      </div>
      <div className="switch-control">
        {children}
        <span className="settings-state-word">{words[checked ? 0 : 1]}</span>
        <Switch checked={checked} label={label} labelHidden disabled={disabled} onChange={onChange} />
      </div>
    </div>
  );
}
