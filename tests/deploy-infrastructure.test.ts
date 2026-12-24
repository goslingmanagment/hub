import { describe, expect, it } from "vitest";

// @ts-expect-error a plain script without types
import { infrastructureFingerprint } from "../scripts/deploy-infrastructure.mjs";

// A deploy of the app services alone is allowed only while this digest stays: a change that would recreate PostgreSQL
// must move it, and a network only the app services join must not.

const config = (over: { networks?: Record<string, unknown>; postgres?: Record<string, unknown>; api?: Record<string, unknown> } = {}) => ({
  name: "agency-hub",
  services: { postgres: { image: "postgres:16", networks: { default: null }, ...over.postgres }, api: { networks: { default: null }, ...over.api } },
  networks: { default: { name: "agency-hub_default" }, ...over.networks },
  volumes: { postgres_data: { name: "agency-hub_postgres_data" } },
});
const shared = { "agency-internal": { name: "agency-internal", external: true } };

describe("the infrastructure digest of a release", () => {
  const before = infrastructureFingerprint(config());

  it("stays when the app services join an external network", () => {
    expect(infrastructureFingerprint(config({ networks: shared, api: { networks: { default: null, "agency-internal": {} } } }))).toBe(before);
  });

  it("stays when the api gets its stand-in for a deploy", () => {
    const { services, ...rest } = config();
    expect(infrastructureFingerprint({ ...rest, services: { ...services, "api-standby": { profiles: ["deploy"] } } })).toBe(before);
  });

  it("moves when PostgreSQL joins it, when the stack makes a network itself, and when PostgreSQL changes", () => {
    expect(infrastructureFingerprint(config({ networks: shared, postgres: { networks: { default: null, "agency-internal": null } } }))).not.toBe(before);
    const joined = infrastructureFingerprint(config({ postgres: { networks: { default: null, "agency-internal": null } } }));
    expect(infrastructureFingerprint(config({ networks: shared, postgres: { networks: { default: null, "agency-internal": null } } }))).not.toBe(joined);
    expect(infrastructureFingerprint(config({ networks: { own: { name: "agency-hub_own" } } }))).not.toBe(before);
    expect(infrastructureFingerprint(config({ postgres: { image: "postgres:17" } }))).not.toBe(before);
  });
});
