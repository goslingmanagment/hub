import { hashString } from "./core.ts";

/** The demo's avatars: shapes and colours made of the key itself, nobody's face. */

const keyOf = (seed: string): string => [0, 1, 2, 3].map((part) => hashString(`avatar:${seed}:${part}`).toString(16).padStart(8, "0")).join("");

/** Pages without a picture: the badge of the platform stands there in full. */
const PLAIN_PAGES = new Set(["mia-3", "ivy-2"]);

export const demoPageAvatar = (label: string): string | undefined => (PLAIN_PAGES.has(label) ? undefined : keyOf(`page:${label}`));

/** About three fans in ten have one, as it is on the platforms. */
export const demoFanAvatar = (platformUserId: string): string | undefined =>
  hashString(`has-avatar:${platformUserId}`) % 100 < 28 ? keyOf(`fan:${platformUserId}`) : undefined;

/** The picture of a key: a sky, a sun and two hills. */
export function demoAvatarSvg(key: string): string {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = key.match(/../g)!.map((pair) => Number.parseInt(pair, 16));
  const hue = Math.round((a / 255) * 360);
  const other = (hue + 40 + Math.round((b / 255) * 140)) % 360;
  const sun = { x: 28 + (c % 72), y: 26 + (d % 34), r: 12 + (e % 12) };
  const slope = 62 + (f % 26);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue} 62% 62%)"/><stop offset="1" stop-color="hsl(${other} 70% 80%)"/></linearGradient></defs>
<rect width="128" height="128" fill="url(#s)"/>
<circle cx="${sun.x}" cy="${sun.y}" r="${sun.r}" fill="hsl(${other} 90% 92%)"/>
<path d="M0 ${slope} Q36 ${slope - 26} 70 ${slope + 8} T128 ${slope - 6} V128 H0Z" fill="hsl(${hue} 42% 42%)"/>
<path d="M0 ${slope + 30} Q44 ${slope + 4} 84 ${slope + 28} T128 ${slope + 20} V128 H0Z" fill="hsl(${other} 40% 30%)"/>
</svg>`;
}
