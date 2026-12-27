import { expect, it } from "vitest";

import Fastify from "../apps/runtime/node_modules/fastify/fastify.js";
import { trustedProxies } from "../apps/runtime/src/api/server.ts";

// Per-person limits (sign-in, the public forms) count by `request.ip`: behind nginx it must stay the person's.
it.each([
  [1, "203.0.113.7", "203.0.113.7"],
  [1, "198.51.100.1, 203.0.113.7", "203.0.113.7"],
  [2, "198.51.100.1, 203.0.113.7", "198.51.100.1"],
  [false, "203.0.113.7", "127.0.0.1"],
] as const)("TRUST_PROXY=%s and X-Forwarded-For «%s» give %s", async (value, forwarded, ip) => {
  const server = Fastify({ trustProxy: trustedProxies(value) });
  server.get("/", (request) => request.ip);
  const answer = await server.inject({ url: "/", headers: { "x-forwarded-for": forwarded } });
  expect(answer.body).toBe(ip);
  await server.close();
});
