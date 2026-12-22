import { expect, it } from "vitest";
import { BOARD_FRAME_PATHS } from "../apps/runtime/src/api/page-headers.ts";
import { editionAt } from "../apps/workboard/src/app/editionPath.ts";

const base = "/workboard";
it("serves reports in the new board while all embedded screens stay bare at their original paths", () => {
  for (const pathname of [base, base + "/", base + "/report/9", base + "/shifts"]) {
    expect(editionAt(base, pathname)).toEqual({ studio: true, frameDocument: false, previewId: null, routerBase: base });
  }
  for (const pathname of BOARD_FRAME_PATHS) {
    expect(editionAt(base, pathname)).toEqual({ studio: false, frameDocument: true, previewId: null, routerBase: base });
  }
  expect(editionAt(base, base + "/classic/report/9")).toEqual({
    studio: false, frameDocument: false, previewId: null, routerBase: base + "/classic",
  });
});

it.each(["/workboard", "/workboard/beta"])("keeps the preview identity on %s and refuses invalid ids", (root) => {
  const who = root + "/preview/42";
  expect(editionAt(base, who + "/report/9")).toEqual({
    studio: true, frameDocument: false, previewId: 42, routerBase: who,
  });
  for (const id of ["", "/bad", "/0", "/9007199254740992"]) {
    expect(editionAt(base, root + "/preview" + id).previewId).toBe(0);
  }
  expect(editionAt(base, root + "/frame/report").frameDocument).toBe(root === base);
});
