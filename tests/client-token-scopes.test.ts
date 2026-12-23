import { describe, expect, it } from "vitest";

import {
  CLIENT_HEALTH_INGEST_KIND,
  CLIENT_TOKEN_PROFILE_NAMES,
  CLIENT_TOKEN_PROFILES,
  authIssueDeviceTokenWithPasswordBodySchema,
  authIssueDeviceTokenWithPasswordResponseSchema,
} from "@agency_hub_core/contracts";
import { platforms, type Platform } from "@agency_hub_core/shared";

import { OPERATION_FEATURES } from "../apps/runtime/src/modules/ai/index.ts";
import { clientAiFeatureExistsOn, clientAiFeatureFlag } from "../apps/runtime/src/services/client-ai-switch.ts";
import { CLIENT_FEATURE_REQUIREMENTS, clientFeatureExistsOn } from "../apps/runtime/src/services/client-features.ts";
import { clientTokenIngestKinds, clientTokenIngestProducer } from "../apps/runtime/src/services/client-token-profile.ts";
import { INGEST_KIND_ALLOWLIST } from "../apps/runtime/src/services/ingest-observations.ts";

// chat-extension H-3: the narrow device token's profile, its captures and its AI switch. The token itself, on a
// database: tests/device-token-client-profile.integration.test.ts; what it may do: tests/signin-handoff.integration.test.ts.

const EXTENSION = CLIENT_TOKEN_PROFILES["chat-extension"];

describe("CLIENT_TOKEN_PROFILES[\"chat-extension\"]", () => {
  it("captures only ai_acceptance, a journaled kind, and client_health, which is never journaled", () => {
    expect(clientTokenIngestKinds("chat-extension")).toEqual(["ai_acceptance", "client_health"]);
    // Every kind of the profile has a home: the journal's allowlist, or the
    // health intake (H-11b), which folds the report into rollups with no user.
    expect(EXTENSION.ingestKinds.filter((kind) => !INGEST_KIND_ALLOWLIST.has(kind))).toEqual([CLIENT_HEALTH_INGEST_KIND]);
  });
});

describe("the password sign-in body and its echo", () => {
  const base = { username: "chatter", password: "secret", label: "Firefox · macOS · ChatSpace", mode: "active" as const };

  it("accepts a known client on an active sign-in, and no other mode", () => {
    expect(authIssueDeviceTokenWithPasswordBodySchema.parse({ ...base, client: "chat-extension" }).client)
      .toBe("chat-extension");
    expect(authIssueDeviceTokenWithPasswordBodySchema.parse(base).client).toBeUndefined();
    expect(authIssueDeviceTokenWithPasswordBodySchema.safeParse({ ...base, client: "desktop" }).success).toBe(false);
    const pending = authIssueDeviceTokenWithPasswordBodySchema.safeParse({ ...base, mode: "pending", client: "chat-extension" });
    expect(pending.success).toBe(false);
    expect(pending.error?.issues.map((issue) => issue.path)).toEqual([["mode"]]);
  });

  it("offers exactly the profiles the hub knows", () => {
    const client = authIssueDeviceTokenWithPasswordBodySchema.shape.client.unwrap();
    expect(client.options).toEqual([...CLIENT_TOKEN_PROFILE_NAMES]);
  });

  it("echoes the profile as an open string: null, absent (an older hub) or a later name all parse", () => {
    const issued = {
      mode: "active", token: "t", id: 1, label: "l", keyPrefix: "p", expiresAt: "2026-10-03T00:00:00.000Z",
    };
    for (const client of [null, "chat-extension", "some-later-client"]) {
      expect(authIssueDeviceTokenWithPasswordResponseSchema.parse({ ...issued, client })).toMatchObject({ client });
    }
    expect(authIssueDeviceTokenWithPasswordResponseSchema.parse(issued)).not.toHaveProperty("client");
  });
});

describe("the narrow token's capture producer", () => {
  const long = "9".repeat(65);

  it("is the profile's, with the version from the header as sent, or unknown", () => {
    expect(clientTokenIngestProducer("chat-extension", "chat-extension/1.4.2")).toBe("chat-extension@1.4.2");
    expect(clientTokenIngestProducer("chat-extension", "chat-extension/0.1.0-dev")).toBe("chat-extension@0.1.0-dev");
    expect(clientTokenIngestProducer("chat-extension", "chat-extension/ 1.2.3")).toBe("chat-extension@ 1.2.3");
    expect(clientTokenIngestProducer("chat-extension", `chat-extension/${long}`)).toBe(`chat-extension@${long}`);
    for (const header of [null, "", "chat-extension/", "chat-extension", "desktop/0.1.64", "harvest-0.1.64", "2.7.1",
      "x-chat-extension/1.0.0"]) {
      expect(clientTokenIngestProducer("chat-extension", header), String(header)).toBe("chat-extension@unknown");
    }
  });
});

describe("the narrow token's AI switch", () => {
  const flagsOn = (platform: Platform) =>
    Object.fromEntries(OPERATION_FEATURES.map((feature) => [feature, clientAiFeatureFlag(feature, platform)]));

  it("on OnlyFans puts Coach, Recap, Review, the voice script and the notes fill behind their own flags, every other feature behind the master switch", () => {
    // As before R20 HF-12, but the voice script and the notes fill: voice notes reach OnlyFans pages behind `voice`,
    // the notes (kept in OnlyMonster's fan notes) behind `notes` and `notesFill`, as on Fansly.
    expect(flagsOn("onlyfans")).toEqual({
      "fast-reply": null,
      "improve-draft": null,
      "help-me": null,
      "fan-summary": "recap",
      "chat-review": "review",
      "ping": null,
      "hi-greeting": null,
      "coach-chat": "coach",
      "voice-script": "voice",
      "fan-notes-fill": "notesFill",
    });
  });

  it("[R20 HF-12] on Fansly puts Reply, Fix, Hi and Ping behind drafts, the voice script behind voice, the notes fill behind notesFill", () => {
    expect(flagsOn("fansly")).toEqual({
      "fast-reply": "drafts",
      "improve-draft": "drafts",
      "help-me": null,
      "fan-summary": "recap",
      "chat-review": "review",
      "ping": "drafts",
      "hi-greeting": "drafts",
      "coach-chat": "coach",
      "voice-script": "voice",
      "fan-notes-fill": "notesFill",
    });
    // `drafts` exists on Fansly and Telegram (Reply and Fix there); `voice` and `notesFill` are on OnlyFans and Fansly.
    expect(Object.keys(CLIENT_FEATURE_REQUIREMENTS.drafts)).toEqual(["fansly", "telegram"]);
    for (const flag of ["voice", "notesFill"] as const) {
      expect(Object.keys(CLIENT_FEATURE_REQUIREMENTS[flag]).sort(), flag).toEqual(["fansly", "onlyfans"]);
    }
  });

  it("[R20 HF-2] Help is the extension's on OnlyFans only; every other feature exists on both, and on Fansly each waits for a flag", () => {
    // The owner removed Help from the extension's Fansly site: the narrow token's Help there is refused
    // `platform_unsupported` (the route, tests/client-ai-fansly-drafts.integration.test.ts).
    expect(clientAiFeatureExistsOn("help-me", "onlyfans")).toBe(true);
    expect(clientAiFeatureExistsOn("help-me", "fansly")).toBe(false);
    for (const feature of OPERATION_FEATURES.filter((name) => name !== "help-me")) {
      for (const platform of platforms) {
        expect(clientAiFeatureExistsOn(feature, platform), `${platform} ${feature}`).toBe(true);
      }
      // On Fansly no generation is left to the master switch alone, and its flag exists there.
      const flag = clientAiFeatureFlag(feature, "fansly");
      expect(flag, feature).not.toBeNull();
      expect(clientFeatureExistsOn(flag!, "fansly"), feature).toBe(true);
    }
    // Coach, Recap and Review keep their flags, which exist on Fansly since HF-2; Coach on Telegram too.
    expect(Object.keys(CLIENT_FEATURE_REQUIREMENTS.coach)).toEqual(["onlyfans", "fansly", "telegram"]);
    for (const flag of ["recap", "review"] as const) {
      expect(Object.keys(CLIENT_FEATURE_REQUIREMENTS[flag]), flag).toEqual(["onlyfans", "fansly"]);
    }
    // A feature the switch does not know is not its to refuse by platform (the feature route refuses it).
    for (const feature of ["constructor", "toString", "__proto__", "hasOwnProperty", "scan"]) {
      for (const platform of platforms) {
        expect(clientAiFeatureExistsOn(feature, platform), `${platform} ${feature}`).toBe(true);
      }
    }
  });

  it("names no flag for a feature it does not know, prototype names included", () => {
    for (const platform of platforms) {
      for (const feature of ["constructor", "toString", "__proto__", "hasOwnProperty", "scan"]) {
        expect(clientAiFeatureFlag(feature, platform), `${platform} ${feature}`).toBeNull();
      }
    }
  });
});
