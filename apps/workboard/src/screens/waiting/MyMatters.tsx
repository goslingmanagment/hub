import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isMatterInfoKind, waitingProductOf, type Matter } from "@agency_hub_core/contracts";
import { Button, toast } from "@agency_hub_core/ui";
import { formatDateTime } from "@agency_hub_core/ui/format";
import { beta, previewId } from "@/app/edition";
import { useMe } from "@/shared/useMe";
import { kernel } from "@/shared/hub";
import { mattersListQuery, personalMattersQuery } from "@/shared/myMatters";
import { quoted, waitedFor, waitingSince } from "@agency_hub_core/ui/waiting/kinds";
import { rowLink, titleLink } from "./links";

/**
 * The first lines of what waits for the person themself (their own matters, and a lead's of the teams they lead), on
 * «Сегодня» (products package W): the longest waiting first, a colleague's question on their sale before all; the whole
 * list is «Ждут вас». Nothing waits: one quiet line. Hub never serves a chatter another person's matter or one with money.
 */

const MINUTE = 60_000;

/**
 * A colleague wrote your sale to themself (or half): it counts as written at once, you are told (owner, 2026-11-21).
 * The notice stays a week unanswered; «Не согласен» has no deadline.
 */
export const CLAIM_KIND = "sale.claim";

/**
 * The answer to a colleague's take, in the line itself: the sale may be on none of the person's boards (it waits for
 * their next shift), and one press is all an answer is. «Понятно» closes it; «Не согласен» sends it to whoever decides.
 * The line's title opens their board at that row (`titleLink`), so what is answered about is one press away.
 */
export function ClaimAnswer({ claimId }: { claimId: number }) {
  const client = useQueryClient();
  const answer = useMutation({
    mutationFn: (word: "agree" | "disagree") => kernel.saleClaimAnswer({ params: { claimId }, body: { answer: word, note: null } }),
    onSuccess: (_saved, word) => {
      toast.success(word === "agree" ? "Записано" : "Записано: вы не согласны");
      void client.invalidateQueries({ queryKey: ["matters"] });
      void client.invalidateQueries({ queryKey: ["report"] });
    },
    // A failure is said once, by the common words (shared/hub.ts `writeFailed`): never a second toast of its own.
  });
  return (
    <span className="wt-answer">
      <Button size="sm" disabled={answer.isPending || previewId !== null} onClick={() => answer.mutate("agree")}>Понятно</Button>
      <Button size="sm" disabled={answer.isPending || previewId !== null} onClick={() => answer.mutate("disagree")}>Не согласен</Button>
    </span>
  );
}

function Row({ matter, now }: { matter: Matter; now: number }) {
  const since = waitingSince(matter);
  const claim = matter.kind === CLAIM_KIND;
  const claimId = claim && typeof matter.evidence.claimId === "number" ? matter.evidence.claimId : null;
  const why = claim && typeof matter.evidence.note === "string" && matter.evidence.note.trim() !== "" ? matter.evidence.note.trim() : null;
  const pages = matter.pageLabels.join(", ");
  /*
   * The age stands in the line under the title, after the page and before a colleague's why: a card is a third of the
   * screen wide, and a cell of its own beside the title would break the title onto a second line for a word or two.
   * Before the why, so a long why that is cut at two lines never cuts the age.
   */
  return (
    <li className="wt-line">
      <div className="wt-line__main">
        <span className="wt-line__title">{claim && matter.link ? titleLink(matter.link, matter.title) : matter.title}</span>
        <span className="wt-line__about">
          {pages !== "" && `${pages} · `}
          <span className="wt-line__age" title={`С ${formatDateTime(since, { yearUnlessCurrent: true })}`}>{waitedFor(since, now)}</span>
          {why !== null && ` · ${quoted(why)}`}
        </span>
      </div>
      <span className="wt-line__go">{claimId !== null ? <ClaimAnswer claimId={claimId} /> : matter.link ? rowLink(matter.link, "Открыть") : null}</span>
    </li>
  );
}

/** How many lines «Сегодня» shows; the rest are in «Ждут вас». */
const SHOWN = 3;

export function useMyMatters(workboardOnly: boolean) {
  const { leadsTeam } = useMe();
  const list = useQuery({ ...(leadsTeam ? mattersListQuery : personalMattersQuery), refetchInterval: MINUTE });
  const matters = (list.data?.matters ?? [])
    .filter((matter) => matter.mine && !isMatterInfoKind(matter.kind) && (!workboardOnly || waitingProductOf(matter.kind) === "workboard"))
    .map((matter) => ({ matter, since: waitingSince(matter) }))
    // A colleague's take comes first: the person's money moved by it. Then the longest waiting.
    .sort((left, right) => Number(right.matter.kind === CLAIM_KIND) - Number(left.matter.kind === CLAIM_KIND)
      || left.since.localeCompare(right.since) || left.matter.id - right.matter.id);
  const now = list.data ? Date.parse(list.data.serverNow) : Date.now();
  return { list, matters, now, personal: beta && !leadsTeam };
}

/** `workboardOnly`: the owner's, whose Workboard list is Workboard's cut (the rest waits in Hub's «Ждут вас»). */
export function MyMatters({ title = "Ждут вас", workboardOnly = false }: { title?: string; workboardOnly?: boolean }) {
  const { list, matters, now, personal } = useMyMatters(workboardOnly);
  // One route to the dated links in «Ждут вас». Repeated reminders never push a decision off Today.
  const posts = personal ? matters.filter(({ matter }) => matter.kind === "shift.report.post_missing") : [];
  const shown = (posts.length > 1 ? matters.filter(({ matter }) => matter.kind !== "shift.report.post_missing") : matters).slice(0, SHOWN);
  if (personal && list.data && !matters.length && !list.isError) return null;
  return (
    <section className="wt-strip" aria-labelledby="wt-mine">
      <h2 className="wt-strip__title" id="wt-mine">
        {title}
        {matters.length > 0 && <Link className="wt-link wt-strip__all" to="/waiting">{matters.length > SHOWN ? `все ${matters.length}` : "открыть"}</Link>}
      </h2>
      {list.isLoading ? <p className="ui-muted wt-strip__none">Смотрим…</p>
        : list.isError && !list.data ? <p className="ui-muted wt-strip__none">Не удалось узнать, что ждёт. Спросим снова через минуту.</p>
          : matters.length === 0 ? <p className="ui-muted wt-strip__none">Сейчас ничего не ждёт.</p>
            : <ul className="wt-sheet wt-lines">
              {shown.map(({ matter }) => <Row key={matter.id} matter={matter} now={now} />)}
              {posts.length > 1 && shown.length < SHOWN && <li className="wt-line">
                <span className="wt-line__main">Посты в «Отчётность» · {posts.length}</span>
                <span className="wt-line__go">{rowLink("/workboard/waiting#reports", "Открыть отчёты")}</span>
              </li>}
            </ul>}
    </section>
  );
}
