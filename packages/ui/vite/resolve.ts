/** What both web apps build alike: tsconfig.web.json's `paths` for Vite, one copy of what must be one, and the browsers of the CSS. */
import { resolve } from "node:path";

const packages = resolve(import.meta.dirname, "../..");

/**
 * The browsers the built CSS is written for: the first ones with `light-dark()`, which every colour of the kit is
 * (packages/look). For an older browser Vite would replace it with variables that take the theme of the page, not of the
 * part of it a colour stands in.
 */
export const webCssTarget = ["chrome123", "edge123", "firefox120", "safari17.5"];

export const webResolve = (app: string) => ({
  alias: {
    "@": resolve(app, "src"),
    "@agency_hub_core/contracts": resolve(packages, "contracts/src/index.ts"),
    "@agency_hub_core/look": resolve(packages, "look/src"),
    "@agency_hub_core/shared": resolve(packages, "shared/src/browser.ts"),
    "@agency_hub_core/ui": resolve(packages, "ui/src"),
    "@kernel/sdk": resolve(packages, "sdk/src/index.ts"),
  },
  // One React, one router, one query client across an app and packages/ui.
  dedupe: ["react", "react-dom", "react-router", "@tanstack/react-query", "zustand", "sonner", "lucide-react"],
});
