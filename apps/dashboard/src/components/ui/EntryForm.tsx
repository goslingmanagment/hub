import { useState, type ComponentPropsWithoutRef } from "react";
import { Eye, EyeOff } from "lucide-react";
import { PLACES } from "@agency_hub_core/look";

/** Same mark as the product switcher. Invitations belong to Workboard. */
export function EntryBrand({ workboard }: { workboard: boolean }) {
  return (
    <h1 className="entry-logo" data-place={workboard ? "workboard" : "hub"}>
      <svg viewBox="0 0 32 32" width={34} height={34} aria-hidden>
        <rect width="32" height="32" rx="9" fill="currentColor" />
        {[16, 11, 7].map((height, index) => (
          <rect key={height} x={7.5 + index * 6.25} y={8} width={4.5} height={height} rx={1.5} opacity={1 - index * .18} fill="white" />
        ))}
      </svg>
      {workboard ? PLACES.workboard : PLACES.hub}
    </h1>
  );
}

/** `again`: the field that repeats the password, so its eye is told from the first one's. */
export function PasswordInput({ again = false, ...props }: Omit<ComponentPropsWithoutRef<"input">, "type" | "className"> & { again?: boolean }) {
  const [shown, setShown] = useState(false);
  const title = shown ? "Скрыть пароль" : "Показать пароль";
  const Icon = shown ? EyeOff : Eye;
  return (
    <div className="entry-password">
      <input {...props} className="ui-input" type={shown ? "text" : "password"} />
      <button type="button" onClick={() => setShown(!shown)} disabled={props.disabled}
        aria-controls={props.id} title={title} aria-label={again ? `${title} в поле повтора` : title}>
        <Icon size={18} aria-hidden />
      </button>
    </div>
  );
}
