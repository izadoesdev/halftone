import { type BigIntStats, readdirSync, statSync } from "node:fs";
import { assetPrefix, createBuildCache, type Files, type serverPages } from "./build";

// Watch events can land after refresh. A directory stamp detects new names but misses in-place
// writes, so retain its listing and check each known file without rescanning or sorting the tree.
export function inputChanges(root: string) {
  const inputs = new Map<string, { stat?: BigIntStats; children?: Set<string> }>();
  inputs.set(root, { children: new Set() });

  // Preserve earlier edits if a later stat or listing fails and the next request retries.
  let changed = new Set<string>();
  function remove(path: string) {
    inputs.get(path)?.children?.forEach(remove);
    inputs.delete(path);
    changed.add(path);
  }

  return () => {
    // Parents precede children. The iterator also visits directories added during this pass.
    for (const [path, input] of inputs) {
      const current = statSync(path, { bigint: true, throwIfNoEntry: false });
      const old = input.stat;
      if (
        old?.ino === current?.ino &&
        old?.size === current?.size &&
        old?.mtimeNs === current?.mtimeNs &&
        old?.ctimeNs === current?.ctimeNs
      )
        continue;
      if (input.children) {
        const next = new Set<string>();
        for (const entry of current?.isDirectory() ? readdirSync(path, { withFileTypes: true }) : []) {
          const name = entry.name;
          if (name === "node_modules" || name === ".git" || name === ".DS_Store") continue;
          const directory = entry.isDirectory();
          if (
            directory &&
            path === root &&
            (name === "dist" || name === ".vercel" || name.startsWith(".halftone-"))
          )
            continue;
          const child = path + "/" + name;
          next.add(child);
          if (input.children.delete(child)) {
            if (directory === !!inputs.get(child)?.children) continue;
            remove(child);
          }
          changed.add(path);
          changed.add(child);
          inputs.set(child, directory ? { children: new Set() } : {});
        }
        if (input.children.size) changed.add(path);
        input.children.forEach(remove);
        input.children = next;
      } else {
        changed.add(path);
      }
      input.stat = current;
    }
    const updates = changed;
    changed = new Set<string>();
    return updates;
  };
}

type Snapshot = {
  files: Files;
  graph: Bun.ModuleGraph;
  live: Awaited<ReturnType<typeof serverPages>>;
  rendering: number;
};

export function devSite(root: string) {
  // Stopping the server must also cancel any builds or requests still in progress.
  const session = new Bun.ModuleGraph();
  const cache = createBuildCache();
  const poll = inputChanges(root);
  let valid = false;
  const previous: Files = new Map();
  let current: Snapshot | undefined;
  let pending: Promise<Snapshot> | undefined;

  async function refresh() {
    let changed = poll();
    if (valid && current && !changed.size) return current;
    for (let attempt = 0; attempt < 3; attempt++) {
      const graph = session.run(() => new Bun.ModuleGraph());
      try {
        const { compile, serverPages } = await graph.import<typeof import("./build")>(
          import.meta.dir + "/build.tsx",
        );
        const files = await graph.run(compile, root, { cache, changed: valid ? changed : undefined });
        const live = await graph.run(serverPages, root, files);
        changed = poll();
        valid = true;
        if (changed.size) continue;
        // Pages already open can still request a lazy chunk from the preceding build.
        previous.clear();
        if (current) {
          for (const [path, file] of current.files) {
            if (path.startsWith(assetPrefix) && !files.has(path)) previous.set(path, file);
          }
          if (current.live.size && !current.rendering) current.graph.dispose();
        }
        return (current = { files, live, graph, rendering: 0 });
      } catch (error) {
        valid = false;
        if (!poll().size) throw error;
      } finally {
        if (current?.graph !== graph || !current.live.size) graph.dispose();
      }
    }
    valid = false;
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
