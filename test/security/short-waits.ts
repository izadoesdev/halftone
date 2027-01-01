/**
 * Preloaded into a server to have it wait 14 seconds instead of 60, where an upload still has to bring 1 KB/s, and to give
 * bodies no more memory than the smallest server does. The site can read what they hold from
 * `globalThis.places`.
 */
const CHANGES: [file: RegExp, ...changes: [from: string, to: string][]][] = [
  [/[\\/]src[\\/]core[\\/]constants\.ts$/, ["IDLE_SECONDS = 60;", "IDLE_SECONDS = 14;"]],
  [
    /[\\/]src[\\/]core[\\/]http-body\.ts$/,
    ["BYTES_TO_STAY_OPEN = 60 * 1024;", "BYTES_TO_STAY_OPEN = 14 * 1024;"],
    // Somebody slow can look fast once more just before this is over. Two of them still have to fit into the longest wait.
    ["SLOW_SECONDS = 5;", "SLOW_SECONDS = 3;"],
  ],
  [
    /[\\/]src[\\/]core[\\/]body-memory\.ts$/,
    ["(processMemory() - MEMORY_OF_SERVER) / 8", "0"],
    ["new OpenBodies();", "new OpenBodies();\nglobalThis.places = [arrivingBodies, bodyMemory, openBodies];"],
  ],
];

Bun.plugin({
  name: "short-waits",
  setup(build) {
    for (const [filter, ...changes] of CHANGES)
      build.onLoad({ filter }, async ({ path }) => {
        let source = await Bun.file(path).text();
        for (const [from, to] of changes) {
          if (!source.includes(from)) throw new Error(`"${from}" is no longer in ${path}. Update this file.`);
          source = source.replace(from, to);
        }
        return { contents: source, loader: "ts" };
      });
  },
});
