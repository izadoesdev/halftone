import type { OnceStore } from "../core/atomic-store";

/** Goes on where it was. From the start, each search would walk past all that are gone, thousands of them. */
type OldestFirst<T> = Iterator<T, undefined>;

interface Held<Item> {
  items: Map<Item, number>;
  oldestFirst: OldestFirst<Item>;
  places: number;
}

interface Holders {
  names: Set<string>;
  oldestFirst: OldestFirst<string>;
}

function noHolders(): Holders {
  const names = new Set<string>();
  return { names, oldestFirst: names.values() };
}

/**
 * Who has how many of the places that all visitors share, such as live connections, to find who has the most without
 * walking them all for every newcomer. An item can take several places.
 *
 * When there is no room, a newcomer gets the newest places of who has the most. It has to make the shares more equal, or
 * two would take the same place from each other for ever. The newest goes because who is there already stays, and because a
 * flood from an address takes its own places first.
 */
export class Places<Item> {
  size = 0;
  private readonly held = new Map<string, Held<Item>>();
  /** At each number of places, the holders that have that many. */
  private readonly holdersWith: (Holders | undefined)[] = [noHolders()];

  private get most(): number {
    return this.holdersWith.length - 1;
  }

  canTakeOver(holder: string, places = 1): boolean {
    return this.most - places >= (this.held.get(holder)?.places ?? 0) + places;
  }

  /** An item that is there already gets these places as well. */
  add(holder: string, item: Item, places = 1): void {
    const { items } = this.held.getOrInsertComputed(holder, () => {
      const items = new Map<Item, number>();
      return { items, oldestFirst: items.keys(), places: 0 };
    });
    items.set(item, (items.get(item) ?? 0) + places);
    this.move(holder, places);
  }

  remove(holder: string, item: Item): void {
    const items = this.held.get(holder)?.items;
    const places = items?.get(item);
    if (!places) return;
    items!.delete(item);
    this.move(holder, -places);
  }

  newestOfLargest(): Item | undefined {
    const [holder = ""] = this.holdersWith[this.most]?.names ?? [];
    const largest = this.held.get(holder);
    return largest && [...largest.items.keys()].at(-1);
  }

  /** It loses its places, so its holder has no longer the most and the search can go on behind both. */
  takeOldestOfLargest(): Item | undefined {
    const holder = this.holdersWith[this.most]?.oldestFirst.next().value;
    if (holder === undefined) return undefined;
    const oldest = this.held.get(holder)!.oldestFirst.next().value!;
    this.remove(holder, oldest);
    return oldest;
  }

  private move(holder: string, places: number): void {
    const held = this.held.get(holder)!;
    this.holdersWith[held.places]?.names.delete(holder);
    held.places += places;
    this.size += places;
    if (held.places) (this.holdersWith[held.places] ??= noHolders()).names.add(holder);
    else this.held.delete(holder);
    while (this.most && !this.holdersWith[this.most]?.names.size) this.holdersWith.pop();
  }
}

/**
 * Remembers keys that may only be used once, such as the token of a form, until they run out. When there is no room, the
 * holder with the most forgets its oldest. So nobody makes the order of another visitor run twice. An item takes one place
 * however many keys it has, or more when it is large, and loses them together.
 */
export class OneTimeKeys<Item extends { keys: string[]; holder: string; expiresAt: number }> {
  private readonly items = new Map<string, Item>();
  private readonly places = new Places<Item>();
  /** It walks them all, so not for every newcomer. */
  private cleansAt = 0;

  constructor(private readonly max: number) {}

  /** From 0 to 1. */
  get used(): number {
    return this.places.size / this.max;
  }

  get(key: string): Item | undefined {
    const item = this.items.get(key);
    return item && item.expiresAt > performance.now() ? item : undefined;
  }

  add(item: Item, places = 1): void {
    for (const key of item.keys) this.forget(this.items.get(key));
    const now = performance.now();
    if (now >= this.cleansAt) {
      this.cleansAt = now + 1000;
      for (const old of this.items.values()) if (old.expiresAt <= now) this.forget(old);
    }
    while (this.places.size && this.places.size + places > this.max) this.forget(this.places.takeOldestOfLargest());
    for (const key of item.keys) this.items.set(key, item);
    this.places.add(item.holder, item, places);
  }

  forget(item: Item | undefined): void {
    if (!item) return;
    for (const key of item.keys) if (this.items.get(key) === item) this.items.delete(key);
    this.places.remove(item.holder, item);
  }
}

/** In places of 1 KB, for all that is remembered. */
const MAX_PLACES = 16_384;

/**
 * Somebody can have all of an IPv6 network /32, which holds more networks /64 than there are places. So once these fill
 * up, a newcomer shares with its /48 and then with its /32, and a flood from there takes its own places.
 */
function widen(holder: string, used: number): string {
  if (used < 0.5 || !holder.endsWith("/64")) return holder;
  return holder
    .split(":")
    .slice(0, used < 0.75 ? 3 : 2)
    .join(":");
}

export function memoryOnceStore() {
  type Kept = { keys: string[]; holder: string; expiresAt: number; value: string };
  const kept = new OneTimeKeys<Kept>(MAX_PLACES);
  return {
    swap(key: string, held: string | undefined, value: string, forMs: number, holder = ""): string | undefined {
      const there = kept.get(key);
      if (there && there.value !== held) return there.value;
      kept.forget(there);
      if (!forMs) return;
      const places = Math.ceil((key.length + value.length) / 1024);
      kept.add({ keys: [key], holder: widen(holder, kept.used), value, expiresAt: performance.now() + forMs }, places);
    },
  } satisfies OnceStore;
}
