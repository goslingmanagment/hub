import { Search, X } from "lucide-react";
import { useRef } from "react";

/** Local filter, distinct from the palette that navigates across Hub. */
export function FindField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="hub-find">
      <Search size={16} aria-hidden />
      <input ref={ref} type="search" aria-label={label} placeholder={label} value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => { if (event.key === "Escape" && value) { event.stopPropagation(); onChange(""); } }} />
      {value && <button type="button" aria-label="Очистить поиск" onClick={() => { onChange(""); ref.current?.focus(); }}><X size={15} /></button>}
    </div>
  );
}
