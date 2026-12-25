/**
 * What was last made of a thing, kept for as long as the thing itself is held. It is given again when everything it was made
 * of is the very same (`Object.is`, one by one), and made anew when anything is another: never by time. One of each thing,
 * the same one for every reader, so nobody writes to it.
 */
export class LastMade<Thing extends object, Made> {
  readonly #made = new WeakMap<Thing, { of: readonly unknown[]; made: Made }>();

  get(thing: Thing, of: readonly unknown[], make: () => Made): Made {
    const last = this.#made.get(thing);
    if (last !== undefined && last.of.length === of.length && last.of.every((one, index) => Object.is(one, of[index]))) return last.made;
    const made = make();
    this.#made.set(thing, { of, made });
    return made;
  }
}
