import { z } from "zod";

import { errorResponseSchema } from "./primitives.ts";

/** The name an avatar is asked for by: random, a new one for a new picture. */
export const avatarKeySchema = z.string().regex(/^[0-9a-f]{32}$/);

export const avatarRouteSchemas = {
  avatar: {
    auth: { kind: "any-session" },
    tags: ["pages"],
    summary: "Binary image/webp — the avatar of a fan or of a page (at most 128 px) by its key, for whoever reads the page; a key never changes its picture",
    params: z.object({ key: avatarKeySchema }),
    response: {
      200: z.string().describe("Binary image/webp"),
      400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema,
    },
  },
} as const;
