import { createLucideIcon, type LucideIcon } from "lucide-react";

/**
 * The icons Lucide has drawn anew since 0.511 or no longer has (the networks' marks), in the drawings the interface has.
 * Every other icon comes from `lucide-react` itself; ESLint sends these names here, so one icon never has two looks.
 * Lucide's own drawings: ISC licence, some of them Feather's, MIT.
 */

type Shape = [tag: "circle" | "line" | "path" | "polygon" | "polyline" | "rect", attributes: Record<string, string | number>];

const circle = (cx: number, cy: number, r: number): Shape => ["circle", { cx, cy, r }];
const line = (x1: number, y1: number, x2: number, y2: number): Shape => ["line", { x1, y1, x2, y2 }];
const rect = (x: number, y: number, width: number, height: number, rx: number): Shape => ["rect", { x, y, width, height, rx }];

// A string is a path. An app takes only the icons it draws:
/* @__NO_SIDE_EFFECTS__ */
function drawn(name: string, ...shapes: (string | Shape)[]): LucideIcon {
  return createLucideIcon(name, shapes.map((shape, key) => {
    const [tag, attributes] = typeof shape === "string" ? ["path", { d: shape }] as const : shape;
    return [tag, { key, ...attributes }];
  }));
}

export const BookOpen = drawn(
  "book-open", "M12 7v14",
  "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
);
export const CalendarClock = drawn(
  "calendar-clock", "M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5", "M16 2v4", "M8 2v4", "M3 10h5",
  "M17.5 17.5 16 16.3V14", circle(16, 16, 6),
);
export const CalendarDays = drawn(
  "calendar-days", "M8 2v4", "M16 2v4", rect(3, 4, 18, 18, 2), "M3 10h18", "M8 14h.01", "M12 14h.01", "M16 14h.01",
  "M8 18h.01", "M12 18h.01", "M16 18h.01",
);
export const CalendarPlus = drawn(
  "calendar-plus", "M16 19h6", "M16 2v4", "M19 16v6", "M21 12.598V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8.5",
  "M3 10h18", "M8 2v4",
);
export const ChartNoAxesColumn = drawn(
  "chart-no-axes-column", line(18, 20, 18, 10), line(12, 20, 12, 4), line(6, 20, 6, 14),
);
export const CircleCheck = drawn("circle-check", circle(12, 12, 10), "m9 12 2 2 4-4");
export const Coins = drawn(
  "coins", circle(8, 8, 6), "M18.09 10.37A6 6 0 1 1 10.34 18", "M7 6h1v4", "m16.71 13.88.7.71-2.82 2.82",
);
export const FileCheck2 = drawn(
  "file-check-2", "M4 22h14a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v4", "M14 2v4a2 2 0 0 0 2 2h4", "m3 15 2 2 4-4",
);
export const FileClock = drawn(
  "file-clock", "M16 22h2a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v3", "M14 2v4a2 2 0 0 0 2 2h4", circle(8, 16, 6),
  "M9.5 17.5 8 16.25V14",
);
export const FileKey = drawn(
  "file-key", "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", circle(10, 16, 2), "m16 10-4.5 4.5",
  "m15 11 1 1",
);
export const FileSearch = drawn(
  "file-search", "M14 2v4a2 2 0 0 0 2 2h4", "M4.268 21a2 2 0 0 0 1.727 1H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v3",
  "m9 18-1.5-1.5", circle(5, 14, 3),
);
export const Flag = drawn("flag", "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z", line(4, 22, 4, 15));
export const Heart = drawn(
  "heart",
  "M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z",
);
export const Images = drawn(
  "images", "M18 22H4a2 2 0 0 1-2-2V6", "m22 13-1.296-1.296a2.41 2.41 0 0 0-3.408 0L11 18", circle(12, 8, 2),
  rect(6, 2, 16, 16, 2),
);
export const Instagram = drawn(
  "instagram", rect(2, 2, 20, 20, 5), "M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z", line(17.5, 6.5, 17.51, 6.5),
);
export const List = drawn("list", "M3 12h.01", "M3 18h.01", "M3 6h.01", "M8 12h13", "M8 18h13", "M8 6h13");
export const ListChecks = drawn("list-checks", "m3 17 2 2 4-4", "m3 7 2 2 4-4", "M13 6h8", "M13 12h8", "M13 18h8");
export const ListFilter = drawn("list-filter", "M3 6h18", "M7 12h10", "M10 18h4");
export const ListOrdered = drawn(
  "list-ordered", "M10 12h11", "M10 18h11", "M10 6h11", "M4 10h2", "M4 6h1v4", "M6 18H4c0-1 2-2 2-3s-1-1.5-2-1",
);
export const ListPlus = drawn("list-plus", "M11 12H3", "M16 6H3", "M16 18H3", "M18 9v6", "M21 12h-6");
export const Megaphone = drawn("megaphone", "m3 11 18-5v12L3 14v-3z", "M11.6 16.8a3 3 0 1 1-5.8-1.6");
export const Menu = drawn("menu", "M4 12h16", "M4 18h16", "M4 6h16");
export const MessageCircle = drawn("message-circle", "M7.9 20A9 9 0 1 0 4 16.1L2 22Z");
export const MessageCircleReply = drawn(
  "message-circle-reply", "M7.9 20A9 9 0 1 0 4 16.1L2 22Z", "m10 15-3-3 3-3", "M7 12h7a2 2 0 0 1 2 2v1",
);
export const MessageSquare = drawn("message-square", "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z");
export const MessageSquareDashed = drawn(
  "message-square-dashed", "M10 17H7l-4 4v-7", "M14 17h1", "M14 3h1", "M19 3a2 2 0 0 1 2 2", "M21 14v1a2 2 0 0 1-2 2",
  "M21 9v1", "M3 9v1", "M5 3a2 2 0 0 0-2 2", "M9 3h1",
);
export const MessageSquareText = drawn(
  "message-square-text", "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z", "M13 8H7", "M17 12H7",
);
export const MessagesSquare = drawn(
  "messages-square", "M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z",
  "M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1",
);
export const MonitorSmartphone = drawn(
  "monitor-smartphone", "M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8", "M10 19v-3.96 3.15", "M7 19h5",
  rect(16, 12, 6, 10, 2),
);
export const Moon = drawn("moon", "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z");
export const Mountain = drawn("mountain", "m8 3 4 8 5-5 5 15H2L8 3z");
export const MousePointer2 = drawn(
  "mouse-pointer-2",
  "M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z",
);
export const PackageCheck = drawn(
  "package-check", "m16 16 2 2 4-4",
  "M21 10V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l2-1.14",
  "m7.5 4.27 9 5.15", ["polyline", { points: "3.29 7 12 12 20.71 7" }], line(12, 22, 12, 12),
);
export const Pause = drawn("pause", rect(14, 4, 4, 16, 1), rect(6, 4, 4, 16, 1));
export const PenLine = drawn(
  "pen-line", "M12 20h9",
  "M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z",
);
export const PencilLine = drawn(
  "pencil-line", "M12 20h9",
  "M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z",
  "m15 5 3 3",
);
export const Play = drawn("play", ["polygon", { points: "6 3 20 12 6 21 6 3" }]);
export const ReceiptText = drawn(
  "receipt-text", "M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z", "M14 8H8", "M16 12H8",
  "M13 16H8",
);
export const Send = drawn(
  "send",
  "M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z",
  "m21.854 2.147-10.94 10.939",
);
export const Settings = drawn(
  "settings",
  "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
  circle(12, 12, 3),
);
export const SlidersHorizontal = drawn(
  "sliders-horizontal", line(21, 4, 14, 4), line(10, 4, 3, 4), line(21, 12, 12, 12), line(8, 12, 3, 12),
  line(21, 20, 16, 20), line(12, 20, 3, 20), line(14, 2, 14, 6), line(8, 10, 8, 14), line(16, 18, 16, 22),
);
export const Smartphone = drawn("smartphone", rect(5, 2, 14, 20, 2), "M12 18h.01");
export const Sparkles = drawn(
  "sparkles",
  "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
  "M20 3v4", "M22 5h-4", "M4 17v2", "M5 18H3",
);
export const Trophy = drawn(
  "trophy", "M6 9H4.5a2.5 2.5 0 0 1 0-5H6", "M18 9h1.5a2.5 2.5 0 0 0 0-5H18", "M4 22h16",
  "M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22",
  "M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22", "M18 2H6v7a6 6 0 0 0 12 0V2Z",
);
export const Twitter = drawn(
  "twitter",
  "M22 4s-.7 2.1-2 3.4c1.6 10-9.4 17.3-18 11.6 2.2.1 4.4-.6 6-2C3 15.5.5 9.6 3 5c2.2 2.6 5.6 4.1 9 4-.9-4.2 4-6.6 7-3.8 1.1 0 3-1.2 3-1.2z",
);
export const Wrench = drawn(
  "wrench",
  "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
);
export const Youtube = drawn(
  "youtube",
  "M2.5 17a24.12 24.12 0 0 1 0-10 2 2 0 0 1 1.4-1.4 49.56 49.56 0 0 1 16.2 0A2 2 0 0 1 21.5 7a24.12 24.12 0 0 1 0 10 2 2 0 0 1-1.4 1.4 49.55 49.55 0 0 1-16.2 0A2 2 0 0 1 2.5 17",
  "m10 15 5-3-5-3z",
);
export const Zap = drawn(
  "zap",
  "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z",
);
