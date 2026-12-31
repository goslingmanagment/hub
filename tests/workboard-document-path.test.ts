import { expect, it } from "vitest";
import { BOARD_FRAME_PATHS } from "../apps/runtime/src/api/page-headers.ts";
import { documentAt } from "@agency_hub_core/shared";
import { workboardAddressOf } from "../apps/runtime/src/workboard/screens.ts";

const base = "/workboard";
it("opens the site at every address but the extension's frames, which stay bare at their own paths", () => {
  for (const pathname of [base, base + "/", base + "/report/9", base + "/shifts"]) {
    expect(documentAt(base, pathname)).toEqual({ frameDocument: false, previewId: null, routerBase: base });
  }
  for (const pathname of BOARD_FRAME_PATHS) {
    expect(documentAt(base, pathname)).toEqual({ frameDocument: true, previewId: null, routerBase: base });
  }
});

it("keeps the preview's identity, opens no frame inside it and refuses invalid ids", () => {
  const who = base + "/preview/42";
  for (const pathname of [who, who + "/report/9", who + "/frame/report"]) {
    expect(documentAt(base, pathname)).toEqual({ frameDocument: false, previewId: 42, routerBase: who });
  }
  for (const id of ["", "/bad", "/0", "/9007199254740992"]) {
    expect(documentAt(base, base + "/preview" + id).previewId).toBe(0);
  }
});

it("reads the same screen and id for a preview document, never a frame, a bad id or a nested preview", () => {
  const who = base + "/preview/42";
  expect(workboardAddressOf(who + "/today?personal=30")).toEqual({ previewId: 42, path: "/today", search: new URLSearchParams("personal=30") });
  for (const path of [who, who + "/", who + "/frame/report", who + "/preview/9/today", base + "/preview/0/today", base + "/preview/bad/today"]) {
    expect(workboardAddressOf(path)).toBeNull();
  }
});
