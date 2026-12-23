import { expect, it } from "vitest";
import { BOARD_FRAME_PATHS } from "../apps/runtime/src/api/page-headers.ts";
import { documentAt } from "../apps/workboard/src/app/documentPath.ts";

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
