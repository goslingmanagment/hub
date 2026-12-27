import { defineConfig, type PluginOption } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { precompressAssets } from "../../packages/ui/vite/precompressAssets.ts";
import { webCssTarget, webResolve } from "../../packages/ui/vite/resolve.ts";
import { stripRouteProse } from "../../packages/ui/vite/stripRouteProse.ts";

// Long-lived third-party code in chunks of its own, so their file names (content hashes) stay the
// same across deploys and a returning browser downloads only the app's code again. Without this,
// React & co. sit in the entry chunk, whose hash changes with every app change, and every lazy chunk
// that imports it is renamed too. `charts` holds recharts and what only it pulls in — never a package
// the shell needs as well, or the entry would import the charts chunk eagerly.
const vendorPackages = new Set([
  "react",
  "react-dom",
  "scheduler",
  "react-router",
  "cookie",
  "set-cookie-parser",
  "@tanstack/query-core",
  "@tanstack/react-query",
  "sonner",
  "zustand",
  "zod",
]);
const chartsPackages = new Set([
  "recharts",
  "victory-vendor",
  "@reduxjs/toolkit",
  "redux",
  "redux-thunk",
  "react-redux",
  "reselect",
  "immer",
  "es-toolkit",
  "decimal.js-light",
  "eventemitter3",
  "internmap",
  "tiny-invariant",
]);

function packageOf(id: string): string | undefined {
  const at = id.lastIndexOf("/node_modules/");
  if (at < 0) return undefined;
  const [scope, name] = id.slice(at + "/node_modules/".length).split("/");
  return scope?.startsWith("@") ? `${scope}/${name}` : scope;
}

// A group takes what its modules import too; the first group has the first choice.
const chunkGroups = [
  { name: "vendor", test: (id: string) => vendorPackages.has(packageOf(id) ?? "") },
  { name: "charts", test: (id: string) => /^d3-/.test(packageOf(id) ?? "") || chartsPackages.has(packageOf(id) ?? "") },
  // What starts with the page is one file, not one for each set of screens that share a part of it.
  { name: "app", tags: ["$initial" as const] },
];

const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? "http://127.0.0.1:3000";

export default defineConfig(({ mode }) => {
  // `vite --mode demo` (pnpm dev:demo): the console with invented data and no
  // hub behind it — see packages/demo/core.ts (one harness and one set of
  // fixtures with Workboard). Imported lazily so no other mode loads it.
  const demo = mode === "demo";
  // The SDK keeps every route; their prose (summary, description) is the server's OpenAPI only.
  const plugins: PluginOption[] = [react(), tailwindcss(), stripRouteProse(), precompressAssets()];
  // «Команда» is Workboard at /workboard/ on the console's host (Hub serves both in
  // production). Here it is Workboard's own dev server, behind the same origin:
  // `pnpm dev:workboard:demo` (5190) beside `pnpm dev:demo`, `pnpm dev:workboard` (5191) beside this one.
  const workboard = { target: process.env.VITE_WORKBOARD_PROXY_TARGET ?? `http://localhost:${demo ? 5190 : 5191}`, ws: true };
  if (demo) plugins.push(import("../../packages/demo/plugin.ts").then((module) => module.demoApi()));

  return {
    plugins,
    resolve: webResolve(import.meta.dirname),
    build: {
      cssTarget: webCssTarget,
      rolldownOptions: {
        output: { codeSplitting: { groups: chunkGroups } },
        // No module of these packages has a top-level effect outside itself (a scan of every top-level
        // statement): one nothing imports from may be left out, and one only a lazy screen needs moves there, though
        // the kit's index names them all.
        treeshake: { moduleSideEffects: (id) => !/\/packages\/(?:contracts|sdk|shared|ui)\/src\/.+\.tsx?$/.test(id) },
      },
    },
    server: {
      port: 5173,
      proxy: demo
        ? { "/workboard": workboard }
        : {
            "/workboard": workboard,
            // The browser's Host goes to the API as it is (Vite's string shorthand
            // rewrites it to the target's): the API takes a change only from a
            // page whose Origin names the host it came to, as in production behind
            // nginx. `ws`: the page browser's screen (its WebSocket) too.
            "/api": { target: apiProxyTarget, changeOrigin: false, ws: true },
            "/documentation": apiProxyTarget,
          },
    },
  };
});
