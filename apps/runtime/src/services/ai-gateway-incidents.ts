import {
  findPageById,
  getAiGatewayPageConsecutiveFailureCount,
  type AiGatewayFailurePhase,
  type AiGatewayProvider,
} from "@agency_hub_core/db";

import type { Platform } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { isDirectVendor, type AiGatewayVendor } from "./ai-gateway-pricing.ts";
import {
  openCriticalNotificationIncident,
  resolveCriticalNotificationIncident,
} from "./notification-incidents.ts";

const AI_PROVIDER_FAILURE_THRESHOLD = 3;
/** Direct vendor shares one key and no page proxy: 2 consecutive
 * full-chain failures across live pages open one global outage latch. */
const AI_DIRECT_VENDOR_FAILURE_THRESHOLD = 2;
/** A page's dead proxy fails every provider alike: one latch for all. */
const PAGE_PROXY_SUBKEY = "proxy";
/** The page's provider latch before it was kept per provider: a success of
 * any provider still resolves one an older build left open. */
const LEGACY_PAGE_PROVIDER_SUBKEY = "provider";

type AiIncidentApp = Pick<AppContext, "db"> & {
  logger: Pick<AppContext["logger"], "warn">;
};

export type AiIncidentVendor = AiGatewayVendor;

export interface AiProviderTerminalIncidentInput {
  provider: AiGatewayProvider;
  /** Actual upstream vendor when aliased on the wire (e.g. "aistar" on "openrouter"). */
  vendor?: AiIncidentVendor;
  /** Whether the request traversed the page's egress proxy (false for direct vendors like AI STAR). */
  viaPageProxy?: boolean;
  /** Explicit model pin (raw gateway / CLI smoke): never opens or increments outage streaks. */
  modelPinned?: boolean;
  outcome: "completed" | "failed" | "cancelled";
  pageId: number | null;
  pageLabel?: string | null;
  platform?: Platform | null;
  errorCode: string | null;
  failurePhase: AiGatewayFailurePhase | null;
  providerHttpStatus: number | null;
  completedAt: Date;
}

/**
 * Runs after the terminal ledger row and restricted capture have settled.
 * Every dependency failure is swallowed here: paging is downstream
 * observability and can never rewrite the chatter-facing stream outcome.
 */
export async function reconcileAiProviderTerminalIncident(
  app: AiIncidentApp,
  input: AiProviderTerminalIncidentInput,
) {
  try {
    // A refusal is about one chat's content, not a provider outage: it pages
    // no one and proves nothing recovered.
    if (input.outcome === "cancelled" || input.errorCode === "provider_refused") {
      return;
    }

    const vendor: AiIncidentVendor = input.vendor ?? input.provider;
    const viaPageProxy = input.viaPageProxy ?? !isDirectVendor(vendor);

    if (input.outcome === "completed") {
      // Billing/auth keep one global latch per vendor. Per the owner
      // ruling, the vendor's next successful generation is its recovery
      // signal — never another vendor's: an AI STAR answer says nothing
      // about OpenRouter's or Anthropic's money, and the reverse.
      const billingSubKeys: readonly (string | null)[] = isDirectVendor(vendor)
        ? [vendor]
        : [vendor, null];
      for (const subKey of billingSubKeys) {
        await resolveCriticalNotificationIncident(app, {
          kind: "ai_provider_billing",
          platformAccountId: null,
          pageLabel: null,
          platform: null,
          subKey,
          recoveredAt: input.completedAt,
        });
      }

      if (!viaPageProxy) {
        // Direct vendors own one global outage latch across all live pages.
        await resolveCriticalNotificationIncident(app, {
          kind: "ai_provider_failed",
          platformAccountId: null,
          pageLabel: null,
          platform: null,
          subKey: vendor,
          recoveredAt: input.completedAt,
        });
      }

      if (input.pageId !== null) {
        const page = await resolvePageIdentity(app, input);
        // The stable cause latches keep a dead page proxy distinct from an
        // upstream/provider failure without creating one incident per wire
        // code. Direct vendors (viaPageProxy=false) never prove the page's
        // proxy recovered, but still resolve any legacy per-page vendor latch.
        const pageSubKeys: readonly string[] = viaPageProxy
          ? [PAGE_PROXY_SUBKEY, vendor, LEGACY_PAGE_PROVIDER_SUBKEY]
          : [vendor];
        for (const subKey of pageSubKeys) {
          await resolveCriticalNotificationIncident(app, {
            kind: "ai_provider_failed",
            platformAccountId: input.pageId,
            pageLabel: page.pageLabel,
            platform: page.platform,
            subKey,
            recoveredAt: input.completedAt,
          });
        }
      }
      return;
    }

    const errorCode = input.errorCode ?? "provider_stream_failed";
    const failurePhase = input.failurePhase ?? "stream";
    const errorSummary = aiProviderIncidentSummary({
      vendor,
      errorCode,
      failurePhase,
      providerHttpStatus: input.providerHttpStatus,
    });

    if (errorCode === "provider_billing" || errorCode === "provider_auth") {
      await openCriticalNotificationIncident(app, {
        kind: "ai_provider_billing",
        platformAccountId: null,
        pageLabel: null,
        platform: null,
        subKey: vendor,
        errorCode,
        errorSummary,
        occurredAt: input.completedAt,
      });
      return;
    }

    if (input.modelPinned === true) {
      return;
    }

    if (!viaPageProxy && isDirectVendor(vendor)) {
      // Direct vendor: one global outage latch across all live pages
      // without a provider filter so cross-vendor fallback chains stay coherent.
      const consecutiveFailures = await getAiGatewayPageConsecutiveFailureCount(app.db, {
        modelScope: vendor,
        threshold: AI_DIRECT_VENDOR_FAILURE_THRESHOLD,
      });
      if (consecutiveFailures < AI_DIRECT_VENDOR_FAILURE_THRESHOLD) {
        return;
      }
      await openCriticalNotificationIncident(app, {
        kind: "ai_provider_failed",
        platformAccountId: null,
        pageLabel: null,
        platform: null,
        subKey: vendor,
        errorCode,
        errorSummary,
        occurredAt: input.completedAt,
      });
      return;
    }

    if (input.pageId === null) {
      return;
    }

    // A page proxy is shared across proxied providers, so a proxy-unreachable
    // streak counts across proxied rows on that page (excluding direct vendor
    // rows); a provider-side failure streak stays scoped to this vendor alone.
    const isProxyFailure = errorCode === "provider_proxy_unreachable";
    const consecutiveFailures = await getAiGatewayPageConsecutiveFailureCount(app.db, {
      pageId: input.pageId,
      ...(isProxyFailure
        ? { modelScope: "proxied" as const }
        : {
          provider: input.provider,
          modelScope: "proxied" as const,
        }),
      threshold: AI_PROVIDER_FAILURE_THRESHOLD,
    });
    if (consecutiveFailures < AI_PROVIDER_FAILURE_THRESHOLD) {
      return;
    }

    const page = await resolvePageIdentity(app, input);
    await openCriticalNotificationIncident(app, {
      kind: "ai_provider_failed",
      platformAccountId: input.pageId,
      pageLabel: page.pageLabel,
      platform: page.platform,
      subKey: isProxyFailure ? PAGE_PROXY_SUBKEY : vendor,
      errorCode,
      errorSummary,
      occurredAt: input.completedAt,
    });
  } catch (error) {
    app.logger.warn({
      provider: input.provider,
      pageId: input.pageId,
      outcome: input.outcome,
      errorCode: input.errorCode,
      failurePhase: input.failurePhase,
      providerHttpStatus: input.providerHttpStatus,
      err: error,
    }, "AI provider incident evaluation failed; continuing");
  }
}

async function resolvePageIdentity(
  app: Pick<AiIncidentApp, "db">,
  input: Pick<AiProviderTerminalIncidentInput, "pageId" | "pageLabel" | "platform">,
) {
  if (input.pageLabel !== undefined && input.platform !== undefined) {
    return {
      pageLabel: input.pageLabel,
      platform: input.platform,
    };
  }
  if (input.pageId === null) {
    return { pageLabel: null, platform: null };
  }
  const stored = await findPageById(app.db, input.pageId);
  return {
    pageLabel: stored?.page.label ?? null,
    platform: stored?.page.platform ?? null,
  };
}

function aiProviderIncidentSummary(input: {
  vendor: AiIncidentVendor;
  errorCode: string;
  failurePhase: AiGatewayFailurePhase;
  providerHttpStatus: number | null;
}) {
  const provider = input.vendor === "anthropic"
    ? "Anthropic"
    : input.vendor === "aistar"
      ? "AI STAR"
      : input.vendor === "google" ? "Google Cloud" : "OpenRouter";
  const status = input.providerHttpStatus === null
    ? ""
    : ` (HTTP ${input.providerHttpStatus})`;
  switch (input.errorCode) {
    case "provider_billing":
      return `${provider} billing rejected AI generation${status}`;
    case "provider_auth":
      return `${provider} authentication rejected AI generation${status}`;
    case "provider_rate_limited":
      return `${provider} rate-limited AI generation${status}`;
    case "provider_unavailable":
      return `${provider} was unavailable for AI generation${status}`;
    case "provider_proxy_unreachable":
      return `Page egress proxy was unreachable for ${provider} AI generation`;
    default:
      return `${provider} AI generation failed during ${input.failurePhase}${status}`;
  }
}
