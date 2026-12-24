import { isHubBeta } from "@/lib/hubEdition";
import { useState, type ComponentPropsWithoutRef } from "react";
import { Eye, EyeOff } from "lucide-react";
import { PLACES } from "@agency_hub_core/look";

/** Same mark as the product switcher. Invitations belong to Workboard. */
export function EntryBrand({ workboard }: { workboard: boolean }) {
  if (!isHubBeta) return <h1 className="entry-logo">{workboard ? PLACES.workboard : PLACES.hub}</h1>;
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

export function PasswordInput(props: Omit<ComponentPropsWithoutRef<"input">, "type">) {
  const [shown, setShown] = useState(false);
  if (!isHubBeta) return <input {...props} type="password" />;
  const title = shown ? "Скрыть пароль" : "Показать пароль";
  const Icon = shown ? EyeOff : Eye;
  return (
    <div className="entry-password">
      <input {...props} type={shown ? "text" : "password"} />
      <button type="button" onClick={() => setShown(!shown)} disabled={props.disabled}
        aria-controls={props.id} title={title} aria-label={props.id === "join-password-again" ? `${title} в поле повтора` : title}>
        <Icon size={18} aria-hidden />
      </button>
    </div>
  );
}
