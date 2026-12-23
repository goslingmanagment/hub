import type { MatterWaiter } from "../rules/waiting.ts";

/** An open matter («дело»); a closed one has no row. The key is its id, `u` — the login it waits for, when it waits for one. */
export interface WbMatterDoc {
  kind: string;
  title: string;
  /** What it is about: `client_send` and the attempt's id, `team_question` and its number… */
  object: { type: string; id: string } | null;
  /** Its pages in its own order; none — a matter of every page. */
  pages: { id: number; label: string }[];
  owner: (MatterWaiter & { kind: "role" }) | (MatterWaiter & { kind: "user"; username: string; displayName: string | null });
  /** A team lead's role matter whose pages nobody leads: the owner's, as the acting lead. */
  unled: boolean;
  /** The evidence carries money: only the owner is served such a matter. */
  money: boolean;
  /** What the finding saw: ids, states, moments. */
  evidence: Record<string, unknown>;
  link: string | null;
  openedAt: string;
}
