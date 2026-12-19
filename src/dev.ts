import { readdirSync, statSync } from "node:fs";
import { assetPrefix, createBuildCache, type Files, type serverPages } from "./build";

// Recursive watch events can arrive after the browser's refresh. Check metadata instead,
// including inode and nanosecond timestamps for atomic replacements and same-size saves.
function revision(root: string) {
  const inputs: string[] = [];
  function scan(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name;
      if (name === "node_modules" || name === ".git" || name === ".DS_Store") continue;
      const path = dir + "/" + name;
      if (entry.isDirectory()) {
        if (dir === root && (name === "dist" || name === ".vercel" || name.startsWith(".halftone-")))
          continue;
        inputs.push(path);
        scan(path);
      } else {
        const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
        if (stat) inputs.push(`${path}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
      }
    }
  }
  scan(root);
  return inputs.sort().join("\0");
}

type Snapshot = {
  revision: string;
  files: Files;
  graph: Bun.ModuleGraph;
  live: Awaited<ReturnType<typeof serverPages>>;
  rendering: number;
};

export function devSite(root: string) {
  // Stopping the server must also cancel any builds or requests still in progress.
  const session = new Bun.ModuleGraph();
  const cache = createBuildCache();
  const previous: Files = new Map();
  let current: Snapshot | undefined;
  let pending: Promise<Snapshot> | undefined;

  async function refresh() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = revision(root);
      if (current?.revision === before) return current;
      const graph = session.run(() => new Bun.ModuleGraph());
      try {
        const { compile, serverPages } = await graph.import<typeof import("./build")>(
          import.meta.dir + "/build.tsx",
        );
        const files = await graph.run(compile, root, { cache });
        const live = await graph.run(serverPages, root, files);
        if (revision(root) !== before) continue;
        // Pages already open can still request a lazy chunk from the preceding build.
        previous.clear();
        if (current) {
          for (const [path, file] of current.files) {
            if (path.startsWith(assetPrefix) && !files.has(path)) previous.set(path, file);
          }
          if (current.live.size && !current.rendering) current.graph.dispose();
        }
        return (current = { files, live, graph, revision: before, rendering: 0 });
      } catch (error) {
        if (revision(root) === before) throw error;
      } finally {
        if (current?.graph !== graph || !current.live.size) graph.dispose();
      }
    }
    throw new Error("Site inputs changed during every build. Write generated files in .halftone-cache/.");
  }

  return {
    asset(path: string) {
      if (path.startsWith(assetPrefix)) return current?.files.get(path) ?? previous.get(path);
    },
    load() {
      return (pending ??= refresh().finally(() => (pending = undefined)));
    },
    render(snapshot: Snapshot, key: string, req: Request) {
      const handler = snapshot.live.get(key);
      if (!handler) return;
      snapshot.rendering++;
      return snapshot.graph.run(handler, req).finally(() => {
        // Disposing a graph cancels its timers and I/O, including in-flight renders.
        snapshot.rendering--;
        if (!snapshot.rendering && snapshot !== current) snapshot.graph.dispose();
      });
    },
    close() {
      session.dispose();
      current = undefined;
      pending = undefined;
      previous.clear();
    },
  };
}
