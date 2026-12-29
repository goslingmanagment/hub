import { readFileSync, readdirSync } from "node:fs";

import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";
import tsParser from "@typescript-eslint/parser";

const moneyRestriction = {
  selector: "CallExpression > Identifier[name='toMills']",
  message: "toMills was deleted: use millsFromInteger / millsFromDollars / millsFromCents.",
};
// Dollars become mills only in the codec. Descendant, so a longer product or a sum inside the rounding is caught too.
const rawMillsRestriction = {
  selector: "CallExpression[callee.object.name='Math'][callee.property.name='round'] BinaryExpression[operator='*'] > Literal[value=1000]",
  message: "Raw dollars to mills: use a constructor from packages/shared/src/money.ts (millsFromDollars, or millsFromDollarsRounded for a float). Not money? Name the factor (`seconds * MS_PER_SECOND`).",
};
const dynamicUndiciRestriction = {
  selector: "ImportExpression > Literal[value='undici']",
  message: "Dynamic undici imports bypass the egress wall: use undiciRequest from @agency_hub_core/shared (http-client) or resolve transports via resolveEgress.",
};
const undiciRestrictions = [{
  selector: "ImportDeclaration[source.value='undici'][importKind='value']",
  message: "Import undici only inside services/egress or packages/shared/http-client: resolve transports via resolveEgress.",
}, dynamicUndiciRestriction];
const websocketMessage = "WebSocket transport belongs only in services/egress: use the page-scoped egress constructor.";
const dynamicWsRestriction = {
  selector: "ImportExpression > Literal[value=/^ws($|\\u002F)/]",
  message: websocketMessage,
};
// Workboard's rows (0487) have one writer a lane: a second one tears the order of the revisions. The write itself is in the
// repository; whoever names it, or writes the table with SQL of its own, is the second writer.
const wbRowsMessage = "wb_rows is written by apps/runtime/src/workboard/lane.ts and audit.ts alone, through packages/db's writeWbRows: leave a mark in wb_dirty instead.";
const wbRowsSql = String.raw`/\b(insert\s+into|update(\s+only)?|delete\s+from(\s+only)?|merge\s+into|truncate(\s+table)?(\s+only)?|copy)\s+(\W?public\W?\.)?\W?wb_rows\b/i`;
const wbRowsRestrictions = [`TemplateElement[value.raw=${wbRowsSql}]`, `Literal[value=${wbRowsSql}]`, "Identifier[name='writeWbRows']"]
  .map((selector) => ({ selector, message: wbRowsMessage }));
const wbRowsWriters = ["apps/runtime/src/workboard/{lane,audit}.ts", "packages/db/src/repositories/workboard-rows.ts"];
const coreSyntaxRestrictions = [moneyRestriction, ...undiciRestrictions, dynamicWsRestriction, ...wbRowsRestrictions];

// A kind of row and the code both sides share learn the time from their caller: a row that reads the clock by itself
// changes with no mark and no `dueAt`, and `probeDue` cannot try it at another moment.
const clockRestrictions = [
  "NewExpression[callee.name='Date'][arguments.length=0]", "CallExpression[callee.name='Date']", "MemberExpression[object.name='Date'][property.name='now']",
].map((selector) => ({ selector, message: "The moment is a parameter (`now: Date`) in Workboard's kinds and packages/shared/src/wb: never the process's clock." }));
const kindServicesMessage = "A kind of Workboard's rows imports nothing of services/ but the modules of `kindServices` (eslint.config.mjs): name the rule's module there, or move it to packages/shared/src/wb or packages/db.";
// The modules of services/ a kind may call, as paths under it: they read through the database they are given and nothing
// else (no `app`, no memory between reads), and take the moment from their caller. The clock is forbidden in them below.
const kindServices = [
  "chatter-work.ts",
  "client-held-send-item.ts",
  "client-online-rules.ts",
  "custom-orders/docs.ts",
  "custom-orders/leaders.ts",
  "fan-contact-context.ts",
  "fan-contact-conversation.ts",
  "fan-contact-dates.ts",
  "fan-contact-signals.ts",
  "fan-contact-topics.ts",
  "fan-pulse-calibration.ts",
  "fan-pulse-contact.ts",
  "fan-pulse-context.ts",
  "fan-pulse-cues.ts",
  "fan-pulse-metrics.ts",
  "fan-pulse-read.ts",
  "fan-pulse-reminder.ts",
  "fan-pulse-report.ts",
  "fan-pulse-review.ts",
  "fan-pulse-rules.ts",
  "fan-source-review.ts",
  "fan-source-rows.ts",
  "fan-source-sync.ts",
  "fan-source-work.ts",
  "in-conversation-rules.ts",
  "ledger-answers.ts",
  "ledger-pay-rules.ts",
  "ledger-question-rules.ts",
  "ledger-report-rules.ts",
  "matter-kinds.ts",
  "owner-money-tasks.ts",
  "page-workers.ts",
  "people/person-rules.ts",
  "people/start-rules.ts",
  "pots-archive.ts",
  "pots-books.ts",
  "reversal-deductions-read.ts",
  "sale-rule.ts",
  "schedule-slots.ts",
  "share-days.ts",
  "shift-count.ts",
  "shift-live-facts.ts",
  "shift-report-row.ts",
  "shift-review-facts.ts",
  "team-question-docs.ts",
  "team-rules.ts",
  "weekly-pace.ts",
];

const fetchMessage = "A platform or vendor request leaves through apps/runtime/src/services/egress (fetchWithEgress / resolveEgress), behind the right proxy. Our own service? Disable this line, with the reason.";
/** Global transports, under their bare name and as a property of the global object (computed access and destructuring too). */
const banGlobalTransports = (transports) => ({
  "no-restricted-globals": ["error", ...transports],
  "no-restricted-properties": ["error", ...["globalThis", "global", "window", "self"].flatMap((object) =>
    transports.map(({ name, message }) => ({ object, property: name, message })))],
});
const websocketTransport = { name: "WebSocket", message: websocketMessage };
const fetchTransport = { name: "fetch", message: fetchMessage };

// Project Browser (apps/page-browser, plan §3.3). Its processes run their
// TypeScript on Node's type stripping, so only erasable syntax. And the
// network belongs to the modules whose job it is: egress/ (Chrome's way out,
// the SOCKS5), cdp/ (the holder link), holder/ (Chrome's DevTools endpoint)
// and rpc/ (the engine's endpoint); everything else reaches the network only
// through them. Type imports stay allowed.
const pageBrowserErasableOnly = [
  "TSEnumDeclaration",
  "TSModuleDeclaration",
  "TSParameterProperty",
  "TSImportEqualsDeclaration",
  "TSExportAssignment",
].map((selector) => ({ selector, message: "apps/page-browser runs on Node's type stripping: erasable TypeScript only (no enums, namespaces, parameter properties)." }));
const pageBrowserNetworkMessage = "Project Browser: network modules only in egress/, cdp/, holder/ and rpc/ (plan §3.3).";
const pageBrowserNetworkModules = ["net", "http", "https", "tls", "dgram", "http2"].flatMap((name) => [name, `node:${name}`]).concat(["undici", "ws"]);

// The family lint standard, grown from the bootstrap.
// Two layers:
// - Base hygiene seeded from the desktop's config: js/ts recommended,
//   no-unused-vars with the `_` escape hatch, consistent-type-imports,
//   no-explicit-any (assertions across trust boundaries get reviewed).
// - Architecture walls: module boundaries, the egress-only network (imports,
//   WebSocket, fetch), the gateway-only AI SDK imports and the money codec.
//
// Module-boundary walls, both on import SPECIFIERS:
// 1. Path-qualified deep imports naming a modules/ internal (the composition
//    root and services must use "./modules/<m>/index.ts").
// 2. Relative sibling imports from inside a module: every module is a single
//    modules/<name>/index.ts, so "../<other>/<file>" is a cross-module reach —
//    allowed only for "../<other>/index.ts"; "../context.ts" (the shared
//    module context) is one segment and passes.

// The core import rule of apps/runtime and packages/*: a block that adds to it repeats it (a later block replaces a
// rule whole).
const coreRestrictedPaths = [{
  // Vendor AI SDKs live only inside the gateway
  // (services/ai-gateway*) — everything else goes through it, so
  // spend, budgets, and the restricted capture class cannot be
  // bypassed. The exemption block below carves out the gateway.
  name: "@anthropic-ai/sdk",
  message: "Vendor AI SDK imports are gateway-only: call the gateway (prepareAiGatewayStream / runGatewayCompletion).",
}, {
  // Drizzle's builtin `jsonb` JSON.parses a value that
  // node-postgres already parsed, so a stored JSON string comes back as
  // whatever it re-parses to ("4" → 4). Use the `jsonbSafe` custom type
  // in packages/db/src/schema.ts instead — every other export here is
  // fine, so only this one name is blocked.
  name: "drizzle-orm/pg-core",
  importNames: ["jsonb"],
  message: "drizzle's builtin jsonb double-parses on read: declare the column with the jsonbSafe custom type in packages/db/src/schema.ts.",
}];
const moduleDoorPattern = {
  group: [
    "**/modules/*/*",
    "**/modules/*/*/**",
    "!**/modules/*/index.ts",
  ],
  message: "Import a module only through its modules/<name>/index.ts.",
};

// The web: an app never reaches into the other one, packages/ui into neither, and a Workboard screen into another
// screen. What two of them need lives in packages/ui or in apps/workboard/src/shared.
const webFiles = ["apps/{dashboard,workboard}/src/**/*.{ts,tsx}", "packages/ui/src/**/*.{ts,tsx}"];
const workboardScreens = readdirSync(new URL("apps/workboard/src/screens", import.meta.url));
const appPattern = { regex: "(?:^|/)(?:dashboard|workboard)/src/", message: "An app's own code: what both apps need lives in packages/ui." };
const screenPattern = (names) => ({
  regex: `^(?:@/screens|(?:\\.\\./)+(?:screens/)?)/?(?:${names.join("|")})(?:/|$)`,
  message: "Another screen's own code: what two screens need lives in apps/workboard/src/shared.",
});
// An icon has one look: a name packages/ui/src/icons.ts draws is never taken from Lucide, which draws it anew.
const ownIcons = {
  name: "lucide-react",
  importNames: [...readFileSync(new URL("packages/ui/src/icons.ts", import.meta.url), "utf8").matchAll(/^export const (\w+)/gm)].map(([, name]) => name),
  message: "The interface has its own drawing of this icon: packages/ui/src/icons.ts (@agency_hub_core/ui/icons).",
};
const webImports = (...patterns) => ({ "no-restricted-imports": ["error", { paths: [ownIcons], patterns: [appPattern, ...patterns] }] });

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/coverage/**",
      "**/node_modules/**",
      ".claude/worktrees/**",
      "artifacts/**",
      "docs/**",
      "packages/contracts/src/generated/**",
      ".playwright-cli/**",
      // Frozen client SDK bundles (H-1a): generated third-party code, ~1 MB each.
      "tests/fixtures/client-sdks/**",
      // ChatGoose Doctor: a Go program with a page of its own, outside the workspace (CI job `doctor`).
      "tools/connection-doctor/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/scripts/**/*.mjs", "**/*.config.*", "**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        fetch: "readonly",
        performance: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        AbortController: "readonly",
        AbortSignal: "readonly",
        crypto: "readonly",
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": "off",
    },
  },
  {
    files: ["**/*.d.ts"],
    rules: {
      "@typescript-eslint/consistent-type-imports": "off",
    },
  },
  {
    files: ["apps/runtime/src/**/*.ts", "packages/*/src/**/*.ts", "tests/**/*.ts"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      // toMills is dead — money enters through the codec's
      // source-named constructors (packages/shared/src/money.ts) only.
      // Blocks static and dynamic undici value imports; the
      // resolver and existing HTTP importers are exempted below.
      "no-restricted-syntax": ["error", moneyRestriction, ...undiciRestrictions],
      "no-restricted-imports": ["error", { paths: coreRestrictedPaths, patterns: [moduleDoorPattern] }],
    },
  },
  {
    // Whoever writes money or decides whose a sale is reads the source tables, never Workboard's rows of them:
    // an answer a few seconds old would be written as the truth.
    files: ["shift-report-board", "sale-claims", "sale-decisions-door", "pots", "reversal-deductions", "sale-homes"]
      .map((name) => `apps/runtime/src/services/${name}.ts`),
    rules: {
      "no-restricted-imports": ["error", {
        paths: coreRestrictedPaths,
        patterns: [moduleDoorPattern, {
          group: ["**/workboard/rows-read.ts", "**/workboard/ledger-read.ts"],
          message: "A money write never reads Workboard's rows: compute from the source tables.",
        }],
      }],
    },
  },
  {
    files: ["apps/runtime/src/**/*.ts", "packages/*/src/**/*.ts"],
    ignores: ["apps/runtime/src/services/egress/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...coreSyntaxRestrictions, rawMillsRestriction],
      ...banGlobalTransports([websocketTransport, fetchTransport]),
      // A separate rule preserves the core import rule's AI/module walls,
      // including their later exemptions. Namespace/default imports cannot
      // hide a WebSocket alias inside the existing HTTP-only undici homes.
      "@typescript-eslint/no-restricted-imports": ["error", {
        paths: [{
          name: "undici", importNames: ["WebSocket", "default"],
          allowTypeImports: true, message: websocketMessage,
        }],
        // The `ws` package and its subpaths only: a gitignore-style group
        // "ws" would also match any local folder named `ws` (the Sync
        // Engine's `sync/fansly/ws/` decoder and router open no socket).
        patterns: [{ regex: "^ws(?:/|$)", allowTypeImports: true, message: websocketMessage }],
      }],
    },
  },
  {
    files: wbRowsWriters,
    rules: { "no-restricted-syntax": ["error", ...coreSyntaxRestrictions.filter((rule) => !wbRowsRestrictions.includes(rule)), rawMillsRestriction] },
  },
  {
    files: ["apps/runtime/src/workboard/kinds/**/*.ts", "packages/shared/src/wb/**/*.ts", "packages/shared/src/custom-order-rules.ts"],
    rules: { "no-restricted-syntax": ["error", ...coreSyntaxRestrictions, rawMillsRestriction, ...clockRestrictions, {
      selector: "ImportExpression > Literal[value=/services\\u002F/]", message: kindServicesMessage,
    }] },
  },
  {
    files: ["apps/runtime/src/workboard/kinds/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        paths: coreRestrictedPaths,
        patterns: [moduleDoorPattern, { regex: `/services/(?!(?:${kindServices.join("|").replaceAll(".", "\\.")})$)`, message: kindServicesMessage }],
      }],
    },
  },
  ...(kindServices.length === 0 ? [] : [{
    files: kindServices.map((file) => `apps/runtime/src/services/${file}`),
    rules: {
      "no-restricted-syntax": ["error", ...coreSyntaxRestrictions, rawMillsRestriction, ...clockRestrictions],
      "no-restricted-imports": ["error", {
        paths: coreRestrictedPaths,
        patterns: [moduleDoorPattern, { group: ["**/effective-config.ts"], message: "A kind's rule has no switches." }],
      }],
    },
  }]),
  {
    // The browser's own package: it asks Hub on the page's address, there is no egress to go through.
    files: ["packages/ui/src/**/*.ts"],
    rules: banGlobalTransports([websocketTransport]),
  },
  {
    // The codec itself, and tests that spell an amount out.
    files: ["packages/shared/src/money.ts", "apps/runtime/src/**/*.test.ts", "packages/*/src/**/*.test.ts"],
    rules: { "no-restricted-syntax": ["error", ...coreSyntaxRestrictions] },
  },
  {
    // The rest of the code that shows or sends money (the block above takes the .ts of the runtime and the packages).
    files: ["apps/{dashboard,workboard}/src/**/*.{ts,tsx}", "{apps/runtime,packages/*}/src/**/*.tsx", "packages/demo/*.ts"],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: { "no-restricted-syntax": ["error", rawMillsRestriction] },
  },
  {
    // Exemption: the gateway providers are the ONE legal home for
    // vendor AI SDK imports (module-boundary patterns still apply).
    files: ["apps/runtime/src/services/ai-gateway*.ts"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: [
              "**/modules/*/*",
              "**/modules/*/*/**",
              "!**/modules/*/index.ts",
            ],
            message: "Import a module only through its modules/<name>/index.ts.",
          },
        ],
      }],
    },
  },
  {
    // The resolver's own modules are the legal transport home.
    files: ["apps/runtime/src/services/egress/**/*.ts"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      "no-restricted-syntax": ["error", moneyRestriction, rawMillsRestriction],
    },
  },
  {
    // The one HTTP-only undici exception keeps named HTTP imports. A
    // dynamic namespace would also expose WebSocket, so it is not exempt.
    files: ["packages/shared/src/http-client.ts"],
    rules: {
      "no-restricted-syntax": ["error", moneyRestriction, dynamicUndiciRestriction, dynamicWsRestriction, rawMillsRestriction],
    },
  },
  {
    files: ["apps/page-browser/src/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...pageBrowserErasableOnly, {
        selector: "ImportExpression > Literal[value=/^(node:)?(net|http|https|tls|dgram|http2)$/]",
        message: pageBrowserNetworkMessage,
      }],
      "@typescript-eslint/no-restricted-imports": ["error", {
        paths: pageBrowserNetworkModules.map((name) => ({ name, allowTypeImports: true, message: pageBrowserNetworkMessage })),
      }],
      "no-restricted-globals": ["error", ...["WebSocket", "fetch", "EventSource", "XMLHttpRequest"].map((name) => ({ name, message: pageBrowserNetworkMessage }))],
      "no-restricted-properties": ["error", ...["globalThis", "global"].flatMap((object) => ["WebSocket", "fetch"].map((property) => ({
        object, property, message: pageBrowserNetworkMessage,
      })))],
    },
  },
  {
    // What Chrome runs inside the page (plan §3.3, inpage/): a classic
    // script the operator wraps in a function of its own and calls by name
    // (ws/guard.ts), so its one top-level function is used there.
    files: ["apps/page-browser/src/inpage/**/*.js"],
    languageOptions: { sourceType: "script" },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { varsIgnorePattern: "^pbWsGuard$" }],
    },
  },
  {
    files: ["apps/page-browser/src/{egress,cdp,holder,rpc}/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...pageBrowserErasableOnly],
      "@typescript-eslint/no-restricted-imports": "off",
      "no-restricted-globals": "off",
      "no-restricted-properties": "off",
    },
  },
  {
    files: ["apps/runtime/src/modules/*/**/*.ts"],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [
          {
            group: [
              "**/modules/*/*",
              "**/modules/*/*/**",
              "!**/modules/*/index.ts",
            ],
            message: "Import a module only through its modules/<name>/index.ts.",
          },
          {
            // `*` also matches `..`, so exempt parent traversal explicitly:
            // "../../services/x" climbs OUT of modules/ and is not a sibling.
            group: [
              "../*/*",
              "../*/*/**",
              "!../*/index.ts",
              "!../../**",
            ],
            message: "Reach another module only through its ../<name>/index.ts.",
          },
        ],
      }],
    },
  },
  {
    files: webFiles,
    plugins: { "react-hooks": reactHooks },
    rules: { "react-hooks/rules-of-hooks": "error", ...webImports() },
  },
  { files: ["apps/workboard/src/shared/**/*.{ts,tsx}"], rules: webImports(screenPattern(workboardScreens)) },
  ...workboardScreens.map((screen) => ({
    files: [`apps/workboard/src/screens/${screen}/**/*.{ts,tsx}`],
    rules: webImports(screenPattern(workboardScreens.filter((other) => other !== screen))),
  })),
  {
    // One connection report on the screen, copied whole into ChatGoose Doctor's own build
    // (tools/connection-doctor/ui/scripts/sync-report.mjs), where neither Hub's packages nor its router exist. And every
    // string of a report is somebody's computer talking: plain text, never markup, never a link.
    files: ["packages/ui/src/console/report/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{ regex: "^(?!react$|\\./[A-Za-z]+\\.js$)", message: "packages/ui/src/console/report imports `react` and its own files alone: the Doctor's build copies it whole." }],
      }],
      "no-restricted-syntax": ["error", rawMillsRestriction,
        { selector: "ImportExpression", message: "packages/ui/src/console/report has no dynamic imports: the Doctor's build copies it whole." },
        { selector: "JSXAttribute[name.name=/^(dangerouslySetInnerHTML|href|src|srcDoc)$/]", message: "A report's strings are plain text: no HTML, no links, no pictures." },
        { selector: "JSXSpreadAttribute", message: "Name every attribute: a report's own object must not reach an element." },
      ],
    },
  },
);
