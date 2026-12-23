import { defineConfig, type PluginOption } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { basename, resolve } from "path";
import { WORKBOARD_BASE } from "./src/base.ts";
import { precompressAssets } from "../../packages/ui/vite/precompressAssets.ts";
import { stripRouteProse } from "../../packages/ui/vite/stripRouteProse.ts";
import { stripWorkboardZod } from "../../packages/ui/vite/stripWorkboardZod.ts";

const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? "http://127.0.0.1:3000";
const root = resolve(__dirname, "../..");

/** `/workboard/` by default; `WORKBOARD_BASE=/` for an own host. Always with both slashes. */
function base(): string {
  const value = process.env.WORKBOARD_BASE ?? WORKBOARD_BASE;
  return `/${value.replace(/^\/+|\/+$/g, "")}/`.replace("//", "/");
}

/**
 * The built entry goes right after `#root` and starts as soon as it is loaded (`async`): Hub may still be writing the page
 * then (`<!--wb-boot-->`, the runtime's api/workboard-document.ts), and a plain module waits for the page's end. Vite puts
 * it in the head.
 */
function startBeforeThePageEnds(): PluginOption {
  return {
    name: "hub:workboard-entry",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const entry = /[ \t]*<script type="module"([^>]*\ssrc="[^"]+"[^>]*)><\/script>\n?/;
        const attributes = entry.exec(html)?.[1];
        const root = "<div id=\"root\"></div>";
        if (attributes === undefined || !html.includes(root) || !html.includes("<!--wb-boot-->")) {
          throw new Error("Workboard's index.html must keep #root, its entry script and <!--wb-boot-->");
        }
        return html.replace(entry, "").replace(root, () => `${root}\n    <script type="module" async${attributes}></script>`);
      },
    },
  };
}

/**
 * Vite's manifest names a chunk by its module only when the chunk is that module's alone; a screen whose chunk holds
 * another's code too (the report, the review, «Ждут вас») would have no name. Its name is added, so Hub finds every
 * screen's chunk by its file (packages/shared/src/workboard-boot.ts).
 */
function nameEveryScreen(): PluginOption {
  return {
    name: "hub:workboard-screens",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const asset = bundle[".vite/manifest.json"];
        if (asset?.type !== "asset") throw new Error("Workboard's build must write its manifest");
        const manifest = JSON.parse(String(asset.source)) as Record<string, unknown>;
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk" || !chunk.isDynamicEntry || chunk.facadeModuleId !== null) continue;
          for (const id of chunk.moduleIds) {
            const name = /\/apps\/workboard\/(src\/screens\/[^?]+\.tsx)$/.exec(id)?.[1];
            if (name !== undefined) manifest[name] ??= manifest[`_${basename(chunk.fileName)}`];
          }
        }
        asset.source = JSON.stringify(manifest);
      },
    },
  };
}

export default defineConfig(({ command, mode }) => {
  // `vite --mode demo` (pnpm dev:workboard:demo): Workboard with the invented
  // agency of packages/demo and no hub behind it — the same fixtures as the
  // console's demo. Imported lazily so no other mode loads it.
  const demo = mode === "demo";
  // The SDK keeps every route; their prose (summary, description) is the server's OpenAPI only.
  const plugins: PluginOption[] = [react(), tailwindcss(), stripRouteProse(), precompressAssets(), startBeforeThePageEnds(), nameEveryScreen()];
  // Production alone goes without Zod: the dev servers, the demo and the tests validate every answer.
  if (command === "build" && mode === "production") plugins.push(stripWorkboardZod());
  if (demo) {
    plugins.push(import("../../packages/demo/plugin.ts").then((module) => module.demoApi({
      // The role switch lands on Workboard's home (an anonymous visitor too:
      // Workboard says itself that nobody is signed in).
      home: () => base(),
      // No console beside it: the sign-in Workboard sends a signed-out visitor to is the demo's own page.
      signInPage: true,
    })));
  }

  return {
    base: base(),
    plugins,
    resolve: {
      alias: {
        "@": resolve(__dirname, "src"),
        "@agency_hub_core/ui": resolve(root, "packages/ui/src"),
        "@agency_hub_core/look": resolve(root, "packages/look/src"),
        "@agency_hub_core/shared": resolve(root, "packages/shared/src/browser.ts"),
        "@agency_hub_core/contracts": resolve(root, "packages/contracts/src/index.ts"),
        "@kernel/sdk": resolve(root, "packages/sdk/src/index.ts"),
      },
      // One React, one router, one query client across the app and packages/ui.
      dedupe: ["react", "react-dom", "react-router", "@tanstack/react-query", "zustand", "sonner", "lucide-react"],
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      // `.vite/manifest.json`: which chunks a screen loads, for the page's preloads. Hub serves no dotfile (api/server.ts).
      manifest: true,
      // The main chunk carries the SDK's contract schemas (~1 MB, as the console's own).
      chunkSizeWarningLimit: 1200,
      // As the console's: these packages' modules have no top-level effect outside themselves.
      rollupOptions: {
        treeshake: { moduleSideEffects: (id) => !/\/packages\/(contracts|sdk|shared)\/src\//.test(id) },
      },
    },
    server: {
      port: demo ? 5190 : 5191,
      strictPort: demo,
      proxy: demo
        ? undefined
        : {
            // As the console's dev server: the browser's Host goes to the API as it is.
            "/api": { target: apiProxyTarget, changeOrigin: false, ws: true },
          },
    },
  };
});
