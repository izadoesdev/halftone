/**
 * Something Bloodjet's scripts share on `window`. Page content can hold an element with the same id or name, and
 * `window` hands out that element as long as no script has set the name itself.
 */
export function ownGlobal<T>(name: string): T | undefined {
  return Object.hasOwn(globalThis, name) ? (globalThis as unknown as Record<string, T>)[name] : undefined;
}

/** The same for `document`, where an element with that name goes even before what the browser has there. */
export const ownOfDocument = <T>(name: keyof Document): T => Reflect.get(Document.prototype, name, document) as T;
