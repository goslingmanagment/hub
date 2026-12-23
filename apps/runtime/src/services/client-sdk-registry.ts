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
    "bundleSha256": "369343171089a4dc2ace624cb388f997ace32eaed0eab86de6ea4c542cf88bff",
    "contractHash": "50a7b9277661c8d1fde1a1c32717ed1744fb8a726730b413acd22125e805c134",
    "sourceCommit": "5e5eed1d021c92791724a668939876bcbd83d302",
    "vendorDistSha256": "4a84166fad326eaceedd3acfc6b0595655cbcde3186d04a5dc4926f237972c02",
    "zodVersion": "4.6.5",
    "status": "released",
    "clients": [
      {
        "name": "chat-extension",
        "versions": [
          "3.34.2"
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
      "spenderDetail"
    ],
    "fixture": "tests/fixtures/client-sdks/369343171089"
  },
  {
    "bundleSha256": "d3c4f6edfb515b442afe3debd69f489f2613ca94fd9e49ab099d120f248cee95",
    "contractHash": "ac14a9a531fda7468839989775ab4689a22d0c9d2e51d17e748c37872c5ad210",
    "sourceCommit": "dc011183ee38e7d2304eb6b0fe0b87f5e0466262",
    "vendorDistSha256": "5327f5e6117c061e09b5249b45eca895fc050a3dc507f6276fafdf98d3212c3b",
    "zodVersion": "4.6.5",
    "status": "released",
    "clients": [
      {
        "name": "chat-extension",
        "versions": [
          "3.33.0",
          "3.33.1",
          "3.33.9",
          "3.33.10"
        ]
      }
    ],
    "operations": [],
    "fixture": "tests/fixtures/client-sdks/d3c4f6edfb51"
  },
  // client-sdk-registry:end
];
