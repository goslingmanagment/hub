import { z } from "zod";

import type { LegacyLedgerPot, PotsListResponse } from "@agency_hub_core/contracts";

import type { AppContext } from "../bootstrap.ts";
import { ledgerChecked, list, micros, millsOf } from "./ledger-payouts.ts";

/** The pots the ledger kept before `pots_from`, as its doors answer of them. */

const ledgerPotParticipantSchema = z.object({
  person: z.string(),
  from: z.string(),
  to: z.string().nullable().optional().transform((v) => v ?? null),
});

const ledgerPotSchema = z.object({
  slug: z.string(),
  name: z.string(),
  model: z.string(),
  pages: list(z.string()),
  starts_at: z.string(),
  ends_at: z.string().nullable().optional().transform((v) => v ?? null),
  participants: list(ledgerPotParticipantSchema).optional().default([]),
  status: z.string(),
  sales: z.number().int().nonnegative().optional().default(0),
  net_micros: micros.optional().default(0),
});

const ledgerPotsListSchema = z.object({
  pots: list(ledgerPotSchema),
});

export const ledgerPotShowSchema = z.object({
  pot: ledgerPotSchema,
});

export type PotsArchive = PotsListResponse["legacyArchive"];

export const noPotsArchive = (error: string): PotsArchive => ({ available: false, error, pots: [] });

/** What `GET /v1/pots` answered: just now, or when the mirror last asked (`wb_ledger_raw`); undefined — the ledger was never asked. */
export function potsArchiveOf(body: unknown, logger?: AppContext["logger"]): PotsArchive {
  if (body === undefined) return noPotsArchive("Ledger не подключён");
  try {
    const { pots } = ledgerChecked(logger, ledgerPotsListSchema, body, "/v1/pots", "ledger pots: unexpected answer");
    return {
      available: true,
      error: null,
      pots: pots.map((pot): LegacyLedgerPot => ({
        slug: pot.slug,
        name: pot.name,
        model: pot.model,
        pages: pot.pages,
        startsAt: pot.starts_at,
        endsAt: pot.ends_at,
        status: pot.status,
        sales: pot.sales,
        netMills: millsOf(pot.net_micros),
        participants: pot.participants.map((p) => ({ person: p.person, from: p.from, to: p.to })),
      })),
    };
  } catch (error) {
    return noPotsArchive(error instanceof Error ? error.message : String(error));
  }
}
