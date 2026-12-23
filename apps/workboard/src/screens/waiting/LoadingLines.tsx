import { Skeleton } from "@agency_hub_core/ui";

/** The list before its answer: three quiet lines on its sheet. */
export function LoadingLines() {
  return (
    <div className="wt-sheet" aria-busy>
      {[0, 1, 2].map((key) => <div key={key} className="wt-line wt-line--skeleton"><Skeleton width="60%" /><Skeleton width={48} /><span /></div>)}
    </div>
  );
}
