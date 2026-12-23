import type { AnyRowsCheck } from "./check.ts";
import { pagesCheck } from "./pages.ts";

/** One for every builder: a read of Workboard answered from the rows with no check here is not served. */
export const ROWS_CHECKS: readonly AnyRowsCheck[] = [
  pagesCheck,
];
