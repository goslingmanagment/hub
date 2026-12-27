import { Sun } from "lucide-react";
import { Moon } from "@agency_hub_core/ui/icons";
import { useSyncExternalStore } from "react";
import { useThemeStore } from "@agency_hub_core/ui/theme";

const darkQuery = "(prefers-color-scheme: dark)";
function subscribeToScheme(changed: () => void) {
  const scheme = window.matchMedia(darkQuery);
  scheme.addEventListener("change", changed);
  return () => scheme.removeEventListener("change", changed);
}

export function ThemeSwitch({ label = false }: { label?: boolean }) {
  const { theme, setTheme } = useThemeStore();
  const systemDark = useSyncExternalStore(subscribeToScheme, () => window.matchMedia(darkQuery).matches);
  const dark = theme === "dark" || (theme === "system" && systemDark);
  const title = dark ? "Светлая тема" : "Тёмная тема";
  const Icon = dark ? Sun : Moon;
  return (
    <button type="button" className="wb-mode" onClick={() => setTheme(dark ? "light" : "dark")} title={title} aria-label={title}>
      <Icon size={18} aria-hidden />
      {label && <span>{title}</span>}
    </button>
  );
}
