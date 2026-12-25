/** What both web apps resolve alike: tsconfig.web.json's `paths` for Vite, and one copy of what must be one. */
import { resolve } from "node:path";

const packages = resolve(import.meta.dirname, "../..");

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
