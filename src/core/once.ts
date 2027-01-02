/** Runs the work for each key once and keeps what it promised. A failure isn't kept, so whoever asks next tries again. */
export function onceFor<Key, Result>(
  kept: Map<Key, Promise<Result>>,
  key: Key,
  work: () => Promise<Result>,
): Promise<Result> {
  return kept.getOrInsertComputed(key, () =>
    work().catch((error) => {
      kept.delete(key);
      throw error;
    }),
  );
}

export function once<Result>(work: () => Promise<Result>): () => Promise<Result> {
  const kept = new Map<"", Promise<Result>>();
  return () => onceFor(kept, "", work);
}
