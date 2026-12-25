import { useState, type HTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx.js";
import { initialOf } from "./initial.js";

/** ChatGoose's frame has no cookie of Hub's (its requests go over the extension's port), so a picture cannot be asked for there. */
const isFramed = (): boolean => typeof window !== "undefined" && window.top !== window;

export interface AvatarProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  /** Its first letter stands in the picture's place. */
  name: string;
  /** The key Hub gives with the fan or the page; none — there is no picture. */
  avatarKey?: string | null | undefined;
  /** Names are hidden on the screen: no picture is even asked for, and a dot stands for the letter. */
  masked?: boolean | undefined;
  /** What stands in the picture's place instead of the letter, masked or not (the badge of a page's platform). */
  letters?: ReactNode;
  /** A small mark in the corner of a picture that came: what `letters` said before the picture covered them. */
  mark?: ReactNode;
  /** A name's own colour, the same everywhere: people of one table are told apart at a glance. In the dark all are grey. */
  tinted?: boolean;
}

/** The palette's categorical colours, `--ui-series-1` to `-6`. */
const TINTS = 6;
const tintOf = (name: string): number => Array.from(name).reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 997, 0) % TINTS + 1;

/**
 * A fan's or a page's face. The letter is always there and the picture comes over it, so nothing moves when it does, and
 * nothing is missing when it does not (no picture, no rights any more, no connection). The size, the shape and the
 * colour are the screen's own (`className`); a circle by default. Decorative beside a name: pass `aria-hidden`.
 */
export function Avatar({ name, avatarKey, masked = false, letters, mark, tinted = false, className, ...rest }: AvatarProps) {
  return (
    <span className={cx("ui-avatar", className)} data-tint={tinted ? tintOf(name) : undefined} {...rest}>
      {letters ?? (masked ? "·" : initialOf(name).toLocaleUpperCase())}
      {avatarKey && !masked && !isFramed() && <Picture key={avatarKey} avatarKey={avatarKey} mark={mark} />}
    </span>
  );
}

/** One key is one picture for good, so a new key starts anew: the failure of the old one is not its own. */
function Picture({ avatarKey, mark }: { avatarKey: string; mark: ReactNode }) {
  const [state, setState] = useState<"coming" | "shown" | "failed">("coming");
  if (state === "failed") return null;
  return (
    <>
      <img src={`/api/v1/avatars/${avatarKey}`} alt="" loading="lazy" decoding="async" draggable={false}
        onLoad={() => setState("shown")} onError={() => setState("failed")} />
      {state === "shown" && mark !== undefined && <span className="ui-avatar__mark" aria-hidden>{mark}</span>}
    </>
  );
}
