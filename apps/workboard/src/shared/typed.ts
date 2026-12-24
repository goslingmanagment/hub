/** Nothing in the page a reload would take away: no window open, nothing typed. */
export function nothingTyped(): boolean {
  if (document.querySelector('[role="dialog"]') !== null) return false;
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea, input[type="text"], input[type="number"], input:not([type])');
  return [...fields].every((field) => field.value.trim() === "");
}
