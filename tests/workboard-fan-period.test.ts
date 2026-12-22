import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MemoryRouter } from "../packages/ui/node_modules/react-router/dist/development/index.js";
import { useScreenPeriod } from "../packages/ui/src/console/useScreenPeriod.ts";

function SelectedPeriod() {
  const { key } = useScreenPeriod();
  return key;
}

function selected(basename: string, route: string) {
  return renderToStaticMarkup(createElement(
    MemoryRouter,
    { basename, initialEntries: [basename + route] },
    createElement(SelectedPeriod),
  ));
}

it.each(["/workboard", "/workboard/classic", "/workboard/preview/42", "/workboard/beta", "/workboard/beta/preview/42"])(
  "resolves fan periods and filter overrides under %s",
  (base) => {
    expect(selected(base, "/fans?days=30")).toBe("30d");
    expect(selected(base, "/fans?period=30d&filter=cooling")).toBe("all");
    expect(selected(base, "/fans/by-spend")).toBe("all");
    expect(selected(base, "/fans/by-spend/600-plus?period=90d")).toBe("90d");
    expect(selected(base, "/fans/page-a/fansly/42?period=30d")).toBe("30d");
  },
);

it("keeps the console's own screen period at the root", () => {
  expect(selected("/", "?period=30d")).toBe("30d");
});
