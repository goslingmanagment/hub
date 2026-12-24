#!/usr/bin/env node
import { createHash } from "node:crypto";

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
  }
  return value;
}

// Compose resolves interpolation, anchors, defaults and resource names first.
// Only a digest leaves this process: resolved env values must never enter logs.
export function infrastructureFingerprint(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)
    || typeof config.name !== "string" || !config.name
    || !config.services?.postgres || typeof config.services.postgres !== "object"
    || Array.isArray(config.services.postgres)) {
    throw new Error("Invalid resolved Compose configuration: expected project and postgres service");
  }
  // The runtime image's services. An app-scope deploy may add, change or drop
  // any of them; everything else (PostgreSQL first) must stay byte-identical.
  const appServices = new Set(["api", "api-standby", "worker", "scheduler", "sync"]);
  const services = Object.fromEntries(Object.entries(config.services).filter(([name]) => !appServices.has(name)));
  const infrastructure = { name: config.name, services };
  for (const key of ["networks", "volumes", "configs", "secrets"]) {
    const value = config[key] ?? {};
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Invalid Compose infrastructure section: ${key}`);
    }
    infrastructure[key] = value;
  }
  // An external network this stack neither makes nor removes, joined by the app services alone (Ledger's
  // agency-internal, the page browsers' pb-control), is theirs: joining it leaves PostgreSQL as it is.
  const joined = new Set(Object.values(services).flatMap((service) => Object.keys(service?.networks ?? {})));
  infrastructure.networks = Object.fromEntries(Object.entries(infrastructure.networks)
    .filter(([name, network]) => network?.external !== true || joined.has(name)));
  return createHash("sha256").update(JSON.stringify(sorted(infrastructure))).digest("hex");
}

if (import.meta.main) {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  try {
    console.log(infrastructureFingerprint(JSON.parse(input)));
  } catch {
    // JSON parse errors can include fragments of the input, including secrets.
    console.error("Unable to fingerprint resolved Compose infrastructure");
    process.exitCode = 1;
  }
}
