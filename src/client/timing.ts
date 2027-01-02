/** What the server told the open page about itself. A page can't read the headers it arrived with. */
export const timingOf = (entry: string) => {
  const [load] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return load?.serverTiming?.findLast(({ name }) => name === entry)?.description;
};
