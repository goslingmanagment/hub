/** The first letter or digit of a name, for the circle it stands in: «alex.k» → «a». */
export function initialOf(name: string): string {
  return name.trim().match(/\p{L}|\p{N}/u)?.[0] ?? "?";
}
