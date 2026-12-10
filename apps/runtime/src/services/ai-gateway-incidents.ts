import {
  findPageById,
  getAiGatewayPageConsecutiveFailureCount,
  type AiGatewayFailurePhase,
  type AiGatewayProvider,
} from "@agency_hub_core/db";

import type { Platform } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import {
  openCriticalNotificationIncident,
  resolveCriticalNotificationIncident,
} from "./notification-incidents.ts";

const AI_PROVIDER_FAILURE_THRESHOLD = 3;
/** A page's dead proxy fails every provider alike: one latch for all. */
const PAGE_PROXY_SUBKEY = "proxy";
/** The page's provider latch before it was kept per provider: a success of
 * any provider still resolves one an older build left open. */
const LEGACY_PAGE_PROVIDER_SUBKEY = "provider";

type AiIncidentApp = Pick<AppContext, "db"> & {
  logger: Pick<AppContext["logger"], "warn">;
};

export interface AiProviderTerminalIncidentInput {
  provider: AiGatewayProvider;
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

    if (input.outcome === "completed") {
      // Billing/auth keep one global latch per provider. Per the owner
      // ruling, the provider's next successful generation is its recovery
      // signal — never another provider's: an OpenRouter answer says nothing
      // about Anthropic's money, and the reverse. Also resolve any pre-split
      // legacy latch (`subKey: null`) so it cannot stay stranded after deploy.
      for (const subKey of [input.provider, null]) {
        await resolveCriticalNotificationIncident(app, {
          kind: "ai_provider_billing",
          platformAccountId: null,
          pageLabel: null,
          platform: null,
          subKey,
          recoveredAt: input.completedAt,
        });
      }

      if (input.pageId !== null) {
        const page = await resolvePageIdentity(app, input);
        // The stable cause latches keep a dead page proxy distinct from an
        // upstream/provider failure without creating one incident per wire
        // code. A success proves the page's proxy and this provider recovered.
        for (const subKey of [PAGE_PROXY_SUBKEY, input.provider, LEGACY_PAGE_PROVIDER_SUBKEY]) {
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
      provider: input.provider,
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
        subKey: input.provider,
        errorCode,
        errorSummary,
        occurredAt: input.completedAt,
      });
      return;
    }

    if (input.pageId === null) {
      return;
    }

    // A page proxy is shared across providers, so a proxy-unreachable streak
    // counts across all providers on that page; a provider-side failure streak
    // stays scoped to this provider alone.
    const isProxyFailure = errorCode === "provider_proxy_unreachable";
    const consecutiveFailures = await getAiGatewayPageConsecutiveFailureCount(app.db, {
      pageId: input.pageId,
      ...(isProxyFailure ? {} : { provider: input.provider }),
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
      subKey: isProxyFailure ? PAGE_PROXY_SUBKEY : input.provider,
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
  provider: AiGatewayProvider;
  errorCode: string;
  failurePhase: AiGatewayFailurePhase;
  providerHttpStatus: number | null;
}) {
  const provider = input.provider === "anthropic" ? "Anthropic" : "OpenRouter";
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
