/** A sentence that may end on an abbreviation («…1 нояб.»): one full stop, never two. */
export function sentence(text: string): string {
  return text.endsWith(".") ? text : `${text}.`;
}

/** «Firefox · Windows · ChatGoose» → «Firefox, Windows»: the product's own name says nothing here. */
export function deviceWords(label: string): string {
  const parts = label.split("·").map((part) => part.trim()).filter((part) => part !== "" && !/^chatgoose$/i.test(part));
  return parts.join(", ");
}
