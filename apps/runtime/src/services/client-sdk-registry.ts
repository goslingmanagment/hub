// Frozen client SDKs: the vendored @kernel/sdk builds of released (and
// candidate) clients that every hub candidate must keep serving.
//
// Each row is one build, frozen as an esbuild bundle (zod inside) under
// tests/fixtures/client-sdks/<bundle12>/ and run against a live hub by
// tests/client-sdk-compat.integration.test.ts. The row key is the BUNDLE
// digest, not the contract hash: the contract hash is sha256 of the OpenAPI
// document, so SDK code can change under one hash, and two such builds must
// never overwrite each other's fixture. Several rows may therefore share a
// contractHash; whoever lists the hashes dedupes them.
//
// The registry holds only the releases people still run; a release older than
// those is deleted, row and fixture directory, when the next one is registered.
//
// The registry lives hub-side only and is never vendored into a client.
// Rows are written by `node scripts/register-client-sdk.mjs` between the
// markers below, sorted by bundleSha256 — never edit a row by hand.

export const CLIENT_SDK_NAMES = ["chat-extension"] as const;
export type ClientSdkName = (typeof CLIENT_SDK_NAMES)[number];

export interface ClientSdkRegistryRow {
  /** sha256 of `<fixture>/sdk.mjs`: the row key. */
  bundleSha256: string;
  /** KERNEL_CONTRACT_HASH baked into the bundle (sha256 of the OpenAPI document). */
  contractHash: string;
  /** Hub commit the client vendored from: 40 hex, never "-dirty". */
  sourceCommit: string;
  /** sha256 over the client's vendored dist/ (sorted `path\0sha256(file)\n`
   *  lines): lets a client's release gate find its exact row. */
  vendorDistSha256: string;
  /** zod bundled into sdk.mjs: read from the build metafile and checked
   *  against the client's lockfile, since vendorDistSha256 covers dist/ only. */
  zodVersion: string;
  status: "released" | "candidate";
  clients: ReadonlyArray<{ name: ClientSdkName; versions: readonly string[] }>;
  /** Operation keys the compat suite exercises beyond its shared core. */
  operations: readonly string[];
  /** Repo-relative fixture directory: `tests/fixtures/client-sdks/<bundleSha256 first 12>`. */
  fixture: string;
}

export const CLIENT_SDK_REGISTRY: readonly ClientSdkRegistryRow[] = [
  // client-sdk-registry:begin
  {
    "bundleSha256": "04422b906c3eec48fb7f05e6b910a1a6fb01fa8b33bb0f0c039478fff707457c",
    "contractHash": "08b97195fcfc8e046d9fb34bcf8631ecadf2b6ca53dcc22a56d610a39aebf491",
    "sourceCommit": "06ad77fb44626d8197a2624dabe10c43bd0b6fc6",
    "vendorDistSha256": "52069dcda9198fb86e4d23ed72db5043410433a2baab36fd291445abedc78719",
    "zodVersion": "4.6.5",
    "status": "released",
    "clients": [
      {
        "name": "chat-extension",
        "versions": [
          "3.35.0"
        ]
      }
    ],
    "operations": [
      "authIssueDeviceTokenWithPassword",
      "authRevokeCurrentDeviceToken",
      "clientAiUsageDaily",
      "clientAudienceNew",
      "clientBootstrap",
      "clientConversationFeed",
      "clientConversationRecaps",
      "clientFanCard",
      "clientFanClaim",
      "clientFanClaimStatus",
      "clientFanProfileFromGeneration",
      "clientFanQueues",
      "clientSpenderAwaitingReply",
      "clientSpenderStats",
      "pageConversationProfile",
      "pageSpenderAutoLists",
      "spenderDetail",
      "workboardRows"
    ],
    "fixture": "tests/fixtures/client-sdks/04422b906c3e"
  },
  {
    "bundleSha256": "d50a340bc2721857f892337325350df4aa1eabf92c36a86df1e3d127991e2bd0",
    "contractHash": "8cf7d09fad4c03125944545a6200e93fbb6b3979443a9f6d82f5a258fba86867",
    "sourceCommit": "921d2e055c51c5914e24cff170b43049d7514f96",
    "vendorDistSha256": "b8a243c9d5d61c86617e4e65fb828d36cdd92a5e19b3ef49fcdeeeaedb882f03",
    "zodVersion": "4.6.5",
    "status": "released",
    "clients": [
      {
        "name": "chat-extension",
        "versions": [
          "3.34.4"
        ]
      }
    ],
    "operations": [
      "authIssueDeviceTokenWithPassword",
      "authRevokeCurrentDeviceToken",
      "clientAiUsageDaily",
      "clientAudienceNew",
      "clientBootstrap",
      "clientConversationFeed",
      "clientConversationRecaps",
      "clientFanClaim",
      "clientFanClaimStatus",
      "clientFanProfileFromGeneration",
      "clientSpenderAwaitingReply",
      "clientSpenderStats",
      "pageConversationProfile",
      "pageSpenderAutoLists",
      "spenderDetail",
      "workboardRows"
    ],
    "fixture": "tests/fixtures/client-sdks/d50a340bc272"
  },
  // client-sdk-registry:end
];
