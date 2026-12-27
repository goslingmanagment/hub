import { defineConfig, type PluginOption } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { basename } from "node:path";
import { WORKBOARD_BASE } from "./src/base.ts";
import { precompressAssets } from "../../packages/ui/vite/precompressAssets.ts";
import { webCssTarget, webResolve } from "../../packages/ui/vite/resolve.ts";
import { stripRouteProse } from "../../packages/ui/vite/stripRouteProse.ts";
import { stripWorkboardZod } from "../../packages/ui/vite/stripWorkboardZod.ts";

const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? "http://127.0.0.1:3000";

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
 * screen's chunk by its file (the runtime's api/workboard-document.ts).
 */
function nameEveryScreen(): PluginOption {
  return {
    name: "hub:workboard-screens",
    apply: "build",
    // The console uses the whole address book. Workboard's router, menu and search use only Workboard rows.
    // Leave anything other than a literal Hub row intact, including every shared address and redirect.
    transform(code, id) {
      if (!id.endsWith("/packages/ui/src/screens.ts")) return null;
      const offsets = (node: object) => node as { start: number; end: number };
      for (const statement of this.parse(code).body) {
        const node = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
        if (node?.type !== "VariableDeclaration") continue;
        for (const { id, init } of node.declarations) {
          if (id.type !== "Identifier" || id.name !== "SCREENS" || init?.type !== "ArrayExpression") continue;
          const rows = init.elements.flatMap((row) => {
            if (!row) return [];
            if (row.type === "ObjectExpression" && row.properties.some((field) =>
              field.type === "Property" && !field.computed && field.key.type === "Identifier" && field.key.name === "product"
              && field.value.type === "Literal" && field.value.value === "hub",
            )) return [];
            const { start, end } = offsets(row);
            return code.slice(start, end);
          });
          const { start, end } = offsets(init);
          return { code: code.slice(0, start) + "[" + rows.join(",") + "]" + code.slice(end), map: null };
        }
      }
      return null;
    },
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
      rows: true,
    })));
  }

  return {
    base: base(),
    plugins,
    resolve: webResolve(import.meta.dirname),
    build: {
      outDir: "dist",
      emptyOutDir: true,
      cssTarget: webCssTarget,
      // `.vite/manifest.json`: which chunks a screen loads, for the page's preloads. Hub serves no dotfile (api/server.ts).
      manifest: true,
      // `treeshake`, as the console's: these packages' modules have no top-level effect outside themselves.
      rolldownOptions: {
        // Keep React and the router cacheable across screen edits. Share a single set of icons instead of dozens of
        // tiny per-icon requests on a first visit. A group takes what its modules import too: every package they
        // import is named here, so no app code moves into one.
        output: {
          codeSplitting: {
            groups: [
              { name: "foundation", test: /\/node_modules\/(?:react|react-dom|react-router|scheduler)\// },
              { name: "icons", test: /\/(?:node_modules\/lucide-react\/|packages\/ui\/src\/icons\.ts$)/ },
              // What starts with the page is one file, not one for each set of screens that share a part of it.
              { name: "app", tags: ["$initial"] },
            ],
          },
        },
        treeshake: { moduleSideEffects: (id) => !/\/packages\/(?:contracts|sdk|shared|ui)\/src\/.+\.tsx?$/.test(id) },
      },
    },
    server: {
      port: demo ? 5190 : 5191,
      strictPort: demo,
      // As the console's dev server, the browser's Host goes to the API as it is.
      ...(!demo && { proxy: { "/api": { target: apiProxyTarget, changeOrigin: false, ws: true } } }),
    },
  };
});
