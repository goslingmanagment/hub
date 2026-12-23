import type { FocusEvent } from "react";

/**
 * What a link or a row listens to besides being followed: the pointer or the focus coming and leaving, and the press
 * itself (in the capture phase, so the element's own `onClick` stays its own).
 */
export interface LinkIntent {
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onFocus: () => void;
  onBlur: (event: FocusEvent) => void;
  onClickCapture: () => void;
  /** The press going down, a tenth of a second before the click. */
  onPointerDown?: () => void;
}
