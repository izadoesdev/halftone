/**
 * The query of an address, or of its end from the "?" on. Nothing else may take a query out of a text: the rule that guards
 * a page and the page itself would read `??secret=1` in two ways, where the name is "?secret".
 */
export const queryOf = (address: string): URLSearchParams => new URL(address, "http://b.i").searchParams;
