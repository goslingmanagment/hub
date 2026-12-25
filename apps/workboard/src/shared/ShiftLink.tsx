import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { shiftPath, useBackState } from "./links";
import { reviewAhead } from "./reviewRead";

/**
 * A link to one shift's review (`/shifts/:userId/:shiftStart`). Its «←» returns
 * here, with this screen's filters (`backLabel`: «Смены», «alex.k»).
 */
export function ShiftLink({ userId, startedAt, ongoing, backLabel, children, className, title }: {
  userId: number;
  startedAt: string;
  ongoing: boolean;
  backLabel: string;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  const { search } = useLocation();
  const state = useBackState(backLabel);
  return (
    <Link
      to={shiftPath(userId, startedAt, search)}
      state={state}
      className={className ?? "ui-quiet-link"}
      title={title}
      {...reviewAhead(userId, startedAt, ongoing)}
    >
      {children}
    </Link>
  );
}
