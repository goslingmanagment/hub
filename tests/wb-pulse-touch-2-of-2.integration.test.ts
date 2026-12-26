import { vi } from "vitest";

import { touchPart } from "./helpers/workboard-touch-parts.ts";

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

touchPart(import.meta.url);
