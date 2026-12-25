import { Skeleton } from "@agency_hub_core/ui";
import "@/shared/waiting/waiting.css";

/** The list before its answer: three quiet lines on its sheet. */
export function LoadingLines() {
  return (
    <div className="wt-sheet" aria-busy>
      {[0, 1, 2].map((key) => <div key={key} className="wt-line"><Skeleton width="60%" /><Skeleton width={48} /><span /></div>)}
    </div>
  );
}
