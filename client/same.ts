// Props equality for memo(): a card drawn again only when its own data changed.

/** A React element (or portal): it carries $$typeof. Compared by identity, never by its JSON. */
const element = (x: object) => "$$typeof" in x;

/**
 * For memo(): the same props when every value is the same, or the same data (a card's item from a
 * newer view that did not change). Functions and elements count as the same only when they are.
 * A new view then draws only the cards whose data changed.
 */
export function sameProps<P extends object>(a: Readonly<P>, b: Readonly<P>): boolean {
  const keys = Object.keys(a) as (keyof P)[];
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) {
    const x = a[k] as unknown;
    const y = b[k] as unknown;
    if (Object.is(x, y)) continue;
    if (typeof x !== "object" || typeof y !== "object" || x === null || y === null || element(x) || element(y)) return false;
    if (JSON.stringify(x) !== JSON.stringify(y)) return false;
  }
  return true;
}
