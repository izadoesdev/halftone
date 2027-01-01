/** What the entry itself takes, besides its key and value. */
const ENTRY_OVERHEAD = 256;

/** The most memory that a text takes: one byte for each character, or two as soon as one of them needs it. */
export function textBytes(text: string): number {
  return Buffer.byteLength(text) === text.length ? text.length : 2 * text.length;
}

/**
 * A cache with a limit on its bytes. A limit on the number of entries says nothing about memory, because a visitor can
 * often choose how many there are and how large. When it is full, the one goes that was used the longest ago.
 */
export class SizedCache<Value> {
  private readonly entries = new Map<string, { value: Value; bytes: number }>();
  /**
   * Stands at the entry that was used the longest ago, because all it has passed are gone. A new one for each entry that
   * has to go would first step over the places of those that went before, which takes longer the more there were.
   */
  private readonly oldestFirst = this.entries.entries();
  private usedBytes = 0;

  constructor(private readonly maxBytes: number) {}

  get(key: string): Value | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** Returns what had to go. That is the new one when it is too large on its own. */
  set(key: string, value: Value, valueBytes: number): { key: string; value: Value }[] {
    this.delete(key);
    const bytes = textBytes(key) + valueBytes + ENTRY_OVERHEAD;
    if (bytes > this.maxBytes) return [{ key, value }];
    this.entries.set(key, { value, bytes });
    this.usedBytes += bytes;
    const evicted: { key: string; value: Value }[] = [];
    // The new one fits, so there is always one more.
    while (this.usedBytes > this.maxBytes) {
      const [oldest, entry] = this.oldestFirst.next().value!;
      this.delete(oldest);
      evicted.push({ key: oldest, value: entry.value });
    }
    return evicted;
  }

  delete(key: string): void {
    this.usedBytes -= this.entries.get(key)?.bytes ?? 0;
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.usedBytes = 0;
  }
}
