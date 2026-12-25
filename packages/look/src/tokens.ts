/**
 * The design token VALUES of Hub's look, as data: one source for every place
 * that draws with them. A sheet of paper and ink (design-language 2026-11-03):
 * a warm grey ground, a white sheet with hairlines, black exact numbers, blue
 * ink only where something is current or waits for a person. Colour is an event.
 *
 * `COLORS`, `RADIUS` and `SHADOW` are the base; `PRODUCTS` says what Hub and
 * Workboard wear differently. Hub's CSS is GENERATED from here (`node --import tsx/esm
 * packages/look/generate.ts`; CI checks it is fresh), into packages/ui/src/styles:
 *   - tokens.css          every value as `--ui-*`: the base, then the products;
 *   - theme.css           the one Tailwind theme of both apps, which reads `--ui-*`;
 *   - console-tokens.css  the old console kit's names, as links to `--ui-*`.
 * Other repositories take the values through `scripts/vendor-look.mjs` (the
 * extension keeps its own dock palette; ContentOps and TaskIndex keep their
 * component names and take the values).
 *
 * A colour is written for both themes: `[light, dark]`. Text clears 4.5:1 on its
 * own ground in both themes (the console's checked values). Changing a value here
 * changes it everywhere; renaming breaks whoever reads the name.
 */

/** `[light, dark]`, or one value for both themes. */
export type ThemeValue = readonly [light: string, dark: string] | string;

export interface ColorToken {
  value: ThemeValue;
  /** The name after `--ui-`; the Tailwind class has it too (`bg-hover-soft`), with `text…` said as `ink…` (`text-ink-2`). */
  ui: string;
  /** The name after `--color-` in the old console kit; absent: that kit does not read it. */
  console?: string;
  /** What the colour is for. */
  note: string;
}

const both = (light: string, dark: string): ThemeValue => [light, dark];

/** The base colours, grouped by what they mean. */
export const COLORS = {
  // --- Neutrals: the ground, the sheet, the lines, the ink of text ---
  bg: { value: both("#f6f5f3", "#141211"), ui: "bg", console: "bg", note: "The ground." },
  surface: { value: both("#ffffff", "#1c1a18"), ui: "surface", console: "card", note: "The sheet: a card, a table." },
  raised: { value: both("#ffffff", "#2a2724"), ui: "raised", console: "raised", note: "A menu, a window, a tooltip: raised over the sheet." },
  hover: { value: both("#f1efec", "#262321"), ui: "hover", console: "hover", note: "A control under the pointer." },
  hoverSoft: { value: both("#faf9f7", "#211e1c"), ui: "hover-soft", console: "hover-alt", note: "A row under the pointer: quieter than a button's hover." },
  active: { value: both("#ebe8e3", "#2e2a27"), ui: "active", console: "active-bg", note: "The current item of the menu, the avatar." },
  track: { value: both("#ebe8e3", "#262321"), ui: "track", console: "track", note: "The track of a segmented control." },
  picked: { value: both("#ffffff", "#403b37"), ui: "picked", console: "picked", note: "The picked segment on its track." },
  line: { value: both("#e6e3de", "#2f2b28"), ui: "line", console: "border", note: "A hairline." },
  lineSoft: { value: both("#efede9", "#262321"), ui: "line-soft", console: "border-light", note: "A hairline inside a sheet." },
  lineStrong: { value: both("#d3cec7", "#403b37"), ui: "line-strong", console: "border-strong", note: "A field's border." },
  text: { value: both("#1c1917", "#ece8e2"), ui: "text", console: "text-primary", note: "Text, numbers." },
  text2: { value: both("#57534e", "#bdb6ad"), ui: "text-2", console: "text-secondary", note: "Secondary text." },
  text3: { value: both("#736b65", "#a1998f"), ui: "text-3", console: "text-muted", note: "Quiet text: a hint, a header of a column." },
  backdrop: { value: both("rgb(28 25 23 / 0.32)", "rgb(0 0 0 / 0.6)"), ui: "backdrop", console: "backdrop", note: "Under a window." },
  veil: { value: both("rgb(28 25 23 / 0.08)", "rgb(0 0 0 / 0.32)"), ui: "veil", note: "Under a side panel: lighter than a window's, the page stays readable." },

  // --- The one accent: ink. Three uses only: the main button, the current place
  //     (menu, tab, selected row, focus), and what waits for the owner. ---
  accent: { value: both("#34467b", "#95a9df"), ui: "accent", console: "accent", note: "Ink: the current place, a link, focus." },
  accentFill: { value: both("#34467b", "#4f66ab"), ui: "accent-fill", console: "accent-fill", note: "The main button." },
  accentFillHover: { value: both("#41558d", "#5d75bd"), ui: "accent-fill-hover", console: "accent-fill-hover", note: "The main button under the pointer." },
  accentSoft: { value: both("#ebf0fb", "#21293e"), ui: "accent-soft", console: "accent-soft", note: "The ground of a selected row." },
  accentLine: { value: both("#c6d1ec", "#3f4c6e"), ui: "accent-line", console: "accent-border", note: "The line around what is selected." },
  onFill: { value: "#ffffff", ui: "on-fill", console: "on-fill", note: "Text on a filled button." },
  onAccent: { value: both("#ffffff", "#0c0f18"), ui: "on-accent", note: "Text on the ink itself (a step's number)." },

  // --- States: calm, never a whole painted panel ---
  good: { value: both("#15803d", "#5bc98a"), ui: "good", console: "green", note: "Good: a small green dot." },
  goodText: { value: both("#14532d", "#86dca9"), ui: "good-text", console: "success-text", note: "Good: a dark-green word." },
  goodSoft: { value: both("#e8f5ec", "#16301f"), ui: "good-soft", console: "success-soft", note: "Good: a soft ground." },
  goodLine: { value: both("#bfe3cc", "#24503a"), ui: "good-line", console: "success-border", note: "Good: its line." },
  warn: { value: both("#d97706", "#f0a33a"), ui: "warn", console: "warning", note: "Attention: not broken, worth a look." },
  warnText: { value: both("#7a4708", "#f5bd6e"), ui: "warn-text", console: "warning-text", note: "Attention: its word." },
  warnSoft: { value: both("#fdf3e2", "#33240f"), ui: "warn-soft", console: "warning-soft", note: "Attention: a soft ground." },
  warnLine: { value: both("#f1d9b5", "#5a4020"), ui: "warn-line", console: "warning-border", note: "Attention: its line." },
  bad: { value: both("#c53a3a", "#f27c7c"), ui: "bad", console: "danger", note: "Error: broken, a person must act." },
  badText: { value: both("#8f2525", "#f6a0a0"), ui: "bad-text", console: "danger-text", note: "Error: its word." },
  badSoft: { value: both("#fbeaea", "#3a1d1d"), ui: "bad-soft", console: "danger-soft", note: "Error: a soft ground." },
  badLine: { value: both("#f1c4c4", "#5c2b2b"), ui: "bad-line", console: "danger-border", note: "Error: its line." },
  dangerFill: { value: both("#c53a3a", "#b84848"), ui: "danger-fill", console: "danger-fill", note: "A button that deletes or ends something." },
  dangerFillHover: { value: both("#a92f2f", "#c55656"), ui: "danger-fill-hover", console: "danger-fill-hover", note: "That button under the pointer." },

  // --- Better / worse than before: muted text colours, not statuses. A drop of
  //     income is not an alarm, so it is never the error red. ---
  up: { value: both("#356748", "#94c5a4"), ui: "up", console: "up", note: "Better than the period before." },
  down: { value: both("#874b3c", "#dda596"), ui: "down", console: "down", note: "Worse than the period before." },

  // --- An outlier against the team: one calm colour, no grading ---
  markSoft: { value: both("#f6eedd", "#2d2618"), ui: "mark-soft", note: "An outlier: its ground." },
  markText: { value: both("#6b4c12", "#e6c88f"), ui: "mark-text", note: "An outlier: its word." },
  markBar: { value: both("#7a5a1f", "#9d8458"), ui: "mark-bar", note: "A bar worse than the team: the same warmth, never a bright gold in the dark." },

  // --- Chart series (validated as a categorical set in both themes: lightness
  //     band, chroma floor, neighbours apart for colour-blind and normal vision,
  //     3:1 on the sheet). Never a status. ---
  series1: { value: both("#2f5fb3", "#4d86e0"), ui: "series-1", console: "chart-blue", note: "Series 1." },
  series2: { value: both("#d9572a", "#d9612e"), ui: "series-2", note: "Series 2." },
  series3: { value: both("#119467", "#199e70"), ui: "series-3", note: "Series 3." },
  series4: { value: both("#6250d6", "#8f80f0"), ui: "series-4", note: "Series 4." },
  series5: { value: both("#d4568a", "#d55181"), ui: "series-5", note: "Series 5." },
  series6: { value: both("#4d7c0f", "#7a9a1e"), ui: "series-6", note: "Series 6." },
  seriesGreen: { value: both("#15803d", "#2e9e5b"), ui: "series-green", console: "chart-green", note: "Money made against a plan: sales, a goal's line." },
  seriesCompare: { value: both("#9a948b", "#6f685f"), ui: "series-compare", console: "chart-compare", note: "The last period's line, the team's mark on a bar." },

  // --- The platforms' tags ---
  fansly: { value: both("#2f5fb3", "#82a8ec"), ui: "fansly", note: "Fansly's word." },
  fanslySoft: { value: both("#e9f0fb", "#1b2638"), ui: "fansly-soft", note: "Fansly's soft ground." },
  onlyfans: { value: both("#9a5d0e", "#e2a95c"), ui: "onlyfans", note: "OnlyFans's word." },
  onlyfansSoft: { value: both("#fcf1e1", "#33260f"), ui: "onlyfans-soft", note: "OnlyFans's soft ground." },
} as const satisfies Record<string, ColorToken>;

export type ColorName = keyof typeof COLORS;

/** Inter 400/500/600, the system's sans after it; an id or a command is in the system's mono. */
export const FONT = {
  family: "\"Inter\", -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif",
  weightBold: 600,
  mono: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, \"Liberation Mono\", \"Courier New\", monospace",
} as const;

/**
 * The one type scale: size → line height, in px. Nothing below 13 px; 13 only for
 * axes, heat maps and keys.
 */
export const TYPE_SCALE = {
  13: 18,
  14: 20,
  15: 22,
  16: 24,
  17: 24,
  20: 28,
  24: 32,
  28: 36,
  32: 40,
  40: 48,
} as const;

export type TypeSize = keyof typeof TYPE_SCALE;

/** The sizes with a name: `--ui-fs-<size>` / `--ui-lh-<size>`, the class `text-<size>`. */
export const UI_TYPE_SIZES: readonly TypeSize[] = [13, 14, 15, 16, 20, 24, 28, 32];

/** Long reading (a conversation): 16 on 26; a line of reading never wider than 72ch. */
export const READING = { lineHeight: 26, measure: "72ch" } as const;

/** Space: 4 8 12 16 24 32 48 64, nothing else. The key is the step (`--ui-space-<step>`). */
export const SPACE = { 1: 4, 2: 8, 3: 12, 4: 16, 6: 24, 8: 32, 12: 48, 16: 64 } as const;

/** Corners, px: inner (a badge, a field's part), a control, a card. */
export const RADIUS = { inner: 6, control: 8, card: 12 } as const;

/** Heights of a control, px. */
export const CONTROL = { sm: 32, md: 36, lg: 44 } as const;

/** Almost no shadows: a sheet has none. `floatRing` is the hairline around a float. */
export const SHADOW = {
  raised: "0 1px 2px light-dark(rgb(28 25 23 / 0.1), rgb(0 0 0 / 0.4))",
  float: "0 8px 24px light-dark(rgb(28 25 23 / 0.12), rgb(0 0 0 / 0.5))",
  floatRing: "0 0 0 1px light-dark(rgb(28 25 23 / 0.04), rgb(255 255 255 / 0.04))",
} as const;

/** What a product wears over the base: only what differs from it. */
export interface ProductLook {
  /** The mark on the product's <html>. */
  mark: string;
  colors: Partial<Record<ColorName, ThemeValue>>;
  /** Corners, px; `phoneCard`: the card's under 768 px. */
  radius?: { control: number; card: number; phoneCard: number };
  shadow?: { raised: string; float: string };
}

/**
 * The products, each over the one before it.
 *   hub            the owner's console: a cool ground, blue ink;
 *   workboard      every document of Workboard: the ChatGoose family's clay (the extension's `--clay #d97757`),
 *                  darkened where text must clear 4.5:1 on the sheet. The frames ChatGoose opens wear this and the base;
 *   workboardSite  Workboard's own site: a brighter clay on a cool ground.
 */
export const PRODUCTS = {
  hub: {
    mark: "[data-product=\"hub\"]",
    colors: {
      bg: both("#f4f6fb", "#111318"),
      surface: both("#ffffff", "#1b1e25"),
      raised: both("#ffffff", "#242832"),
      hover: both("#eef2fa", "#292e39"),
      hoverSoft: both("#f7f9fd", "#20242d"),
      active: both("#e7ecf6", "#323849"),
      track: both("#e9edf5", "#13161c"),
      picked: both("#ffffff", "#343a48"),
      line: both("#dfe5ef", "#303541"),
      lineSoft: both("#eaeef5", "#2b303a"),
      lineStrong: both("#cbd4e4", "#434d62"),
      text: both("#172038", "#f3f5fb"),
      text2: both("#414e67", "#c0c8da"),
      text3: both("#62708a", "#a4afc5"),
      backdrop: both("rgb(16 28 54 / 0.32)", "rgb(0 0 0 / 0.62)"),
      accent: both("#394ec7", "#a3b2ff"),
      accentFill: both("#4356d5", "#5366db"),
      accentFillHover: both("#3548bf", "#5062cb"),
      accentSoft: both("#ebefff", "#282f50"),
      accentLine: both("#c5d0fc", "#454e82"),
      good: both("#08795e", "#68dabb"),
      goodText: both("#046d53", "#68dabb"),
      goodSoft: both("#e0f6ee", "#16352f"),
      goodLine: both("#b6e4d7", "#235345"),
      warn: both("#b86c10", "#f1b055"),
      warnText: both("#925107", "#fac774"),
      warnSoft: both("#fff5e3", "#392d1e"),
      warnLine: both("#f5deb6", "#594027"),
      bad: both("#c33655", "#ff8899"),
      badText: both("#b52748", "#ff99a7"),
      badSoft: both("#fff0f2", "#40232d"),
      badLine: both("#f7cbd4", "#663140"),
      up: "var(--ui-good)",
      down: "var(--ui-bad)",
      series1: both("#485de1", "#93a6ff"),
      series3: both("#098e81", "#60d3c3"),
      seriesGreen: both("#098c72", "#60cdb2"),
      seriesCompare: both("#96a5be", "#8491a8"),
      fansly: both("#325ca9", "#9fbfff"),
      fanslySoft: both("#edf3ff", "#243452"),
      onlyfans: both("#08778f", "#8bdced"),
      onlyfansSoft: both("#e0f5fa", "#18343e"),
    },
    radius: { control: 9, card: 15, phoneCard: 13 },
    shadow: {
      raised: "0 1px 2px light-dark(rgb(23 39 75 / 0.06), rgb(0 0 0 / 0.15))",
      float: "0 9px 36px light-dark(rgb(22 37 77 / 0.14), rgb(0 0 0 / 0.4)), 0 2px 6px light-dark(rgb(22 37 77 / 0.05), rgb(0 0 0 / 0.2))",
    },
  },
  workboard: {
    mark: "[data-product=\"workboard\"]",
    colors: {
      accent: both("#ad5230", "#e08566"),
      accentFill: both("#ad5230", "#a8502e"),
      accentFillHover: both("#964526", "#b85a35"),
      accentSoft: both("#fbefe9", "#33231b"),
      accentLine: both("#efc9b8", "#61412f"),
    },
  },
  workboardSite: {
    mark: "[data-wb-site]",
    colors: {
      bg: both("#f3f6fa", "#111113"),
      surface: both("#ffffff", "#1c1c1f"),
      raised: both("#ffffff", "#26262b"),
      hover: both("#eaf0f8", "#26262a"),
      hoverSoft: both("#f5f8fc", "#202023"),
      active: both("#e2eaf5", "#303036"),
      track: both("#edf2f8", "#141416"),
      line: both("#dce3ed", "#303034"),
      lineSoft: both("#e7ecf3", "#2b2b30"),
      lineStrong: both("#c5cfdd", "#434349"),
      text: both("#172238", "#f6f5f4"),
      text2: both("#40516a", "#c6c6cd"),
      text3: both("#5a6980", "#a4a4b0"),
      backdrop: both("rgb(19 34 57 / 0.31)", "rgb(0 0 0 / 0.6)"),
      accent: both("#b13d0e", "#ff996e"),
      accentFill: both("#c9470a", "#ff9467"),
      accentFillHover: both("#ac3607", "#ffac89"),
      accentSoft: both("#ffede3", "#392922"),
      accentLine: both("#f6bea1", "#684231"),
      good: both("#006e54", "#65d6a5"),
      goodText: "var(--ui-good)",
      goodSoft: both("#e1f6ef", "#16301f"),
      goodLine: both("#afe5d2", "#24503a"),
      warn: both("#945105", "#f0a33a"),
      warnText: both("#8a5008", "#f4c376"),
      bad: both("#ba2547", "#ff858e"),
      badText: "var(--ui-bad)",
      badSoft: both("#ffebef", "#3a1d1d"),
      badLine: both("#fac2ce", "#5c2b2b"),
      up: "var(--ui-good)",
      down: "var(--ui-bad)",
      series1: both("#de5719", "#ff9161"),
      series2: both("#4673c6", "#d9612e"),
      seriesCompare: both("#7687a0", "#6d6f7e"),
    },
    radius: { control: 9, card: 16, phoneCard: 14 },
    shadow: {
      raised: "0 1px 2px light-dark(rgb(25 46 79 / 0.12), rgb(0 0 0 / 0.4))",
      float: "0 8px 24px light-dark(rgb(25 46 79 / 0.14), rgb(0 0 0 / 0.5)), 0 2px 6px light-dark(rgb(25 46 79 / 0.06), transparent), 0 0 0 1px light-dark(rgb(25 46 79 / 0.06), rgb(255 255 255 / 0.04))",
    },
  },
} as const satisfies Record<string, ProductLook>;

/** Keyboard focus: 2 px of ink, 2 px away. */
export const FOCUS = { width: 2, offset: 2 } as const;

/** Motion: a colour change (`fast`), a box coming in (`slide`), and the one curve of whatever moves (`ease`). */
export const MOTION = { fast: "150ms", slide: "200ms", ease: "cubic-bezier(.2, .8, .2, 1)" } as const;

/** Layers. */
export const LAYERS = { sticky: 4, header: 5, drawer: 10, menu: 20, modal: 30, toast: 40, tooltip: 50 } as const;

/** Where a layout changes, px: the prefix of a class (`md:grid-cols-2`). */
export const BREAKPOINTS = { sm: 640, md: 768, lg: 1024, xl: 1280, "2xl": 1600 } as const;

/** Every value above in one object: what `tokens.json` of a vendored copy holds. */
export const TOKENS = {
  colors: COLORS,
  products: PRODUCTS,
  font: FONT,
  typeScale: TYPE_SCALE,
  uiTypeSizes: UI_TYPE_SIZES,
  reading: READING,
  space: SPACE,
  radius: RADIUS,
  control: CONTROL,
  shadow: SHADOW,
  focus: FOCUS,
  motion: MOTION,
  layers: LAYERS,
  breakpoints: BREAKPOINTS,
} as const;
