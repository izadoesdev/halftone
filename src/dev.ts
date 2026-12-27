import { type BigIntStats, readdirSync, statSync } from "node:fs";
import { assetPrefix, createBuildCache, type Files } from "./build";
import { match, type Route } from "./live";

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
  id: string;
  files: Files;
  graph: Bun.ModuleGraph;
  routes: Route[];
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
  let failure: { error: unknown } | undefined;

  async function refresh(retry: boolean) {
    let changed = poll();
    if (valid && current && !changed.size) return current;
    // Requests retry a failed build. Background checks wait for an edit.
    if (failure && !changed.size && !retry) throw failure.error;
    failure = undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const graph = session.run(() => new Bun.ModuleGraph());
      try {
        const { compile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
        const { serverRoutes } = await graph.import<typeof import("./live")>(import.meta.dir + "/live.ts");
        const files = await graph.run(compile, root, { cache, changed: valid ? changed : undefined });
        const routes = await graph.run(serverRoutes, root, files);
        changed = poll();
        valid = true;
        if (changed.size) continue;
        // Pages already open can still request a lazy chunk from the preceding build.
        previous.clear();
        if (current) {
          for (const [path, file] of current.files) {
            if (path.startsWith(assetPrefix) && !files.has(path)) previous.set(path, file);
          }
          if (current.routes.length && !current.rendering) current.graph.dispose();
        }
        return (current = { id: Bun.randomUUIDv7(), files, routes, graph, rendering: 0 });
      } catch (error) {
        valid = false;
        if (!poll().size) {
          failure = { error };
          throw error;
        }
      } finally {
        if (current?.graph !== graph || !current.routes.length) graph.dispose();
      }
    }
    valid = false;
    throw new Error("Site inputs changed during every build. Write generated files in .halftone-cache/.");
  }

  return {
    asset(path: string) {
      if (path.startsWith(assetPrefix)) return current?.files.get(path) ?? previous.get(path);
    },
    /** The build a request failed on, or nothing when the build itself failed. */
    build: () => (failure ? "" : (current?.id ?? "")),
    load() {
      return (pending ??= refresh(true).finally(() => (pending = undefined)));
    },
    check() {
      return (pending ??= refresh(false).finally(() => (pending = undefined)));
    },
    render(snapshot: Snapshot, path: string, req: Request) {
      const found = match(snapshot.routes, path);
      // As in production, a page with a fixed address wins over a pattern.
      if (found?.route.path.includes(":") && snapshot.files.has(path + "index.html")) return;
      const handler = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
      if (!handler) return;
      snapshot.rendering++;
      return snapshot.graph.run(async () => handler(req, found.params)).finally(() => {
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

// Runs in the browser on every dev page. Production never includes it.
export function liveReload() {
  const page = document.documentElement;
  const failed = page.dataset.halftoneError;
  let current = failed;
  // The browser still has the exact HTML it just loaded, unless the response was private.
  let source = fetch(location.href, { cache: "only-if-cached", mode: "same-origin" })
    .then((res) => (res.ok ? res.text() : undefined))
    .catch(() => undefined);

  function overlay(error?: string) {
    document.getElementById("halftone-error")?.remove();
    if (!error) return;
    const box = document.createElement("pre");
    box.id = "halftone-error";
    box.role = "alert";
    box.textContent = error;
    box.style.cssText = look;
    document.body.append(box);
  }
  const look =
    "position:fixed;inset:0;z-index:2147483647;margin:0;padding:24px;overflow:auto;background:#161616;color:#fff;font:14px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;text-align:left";
  if (failed !== undefined) document.querySelector("pre")!.style.cssText = look;

  async function update() {
    const before = await source;
    if (before === undefined || failed !== undefined) return location.reload();
    const res = await fetch(location.href);
    const after = await res.text();
    const styles = /<link rel="stylesheet" href="([^"]+)">/g;
    const next = [...after.matchAll(styles)].map((match) => match[1]);
    const links = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href^="/_halftone/"]')];
    if (
      !res.ok ||
      before.replace(styles, "") !== after.replace(styles, "") ||
      next.length !== links.length
    )
      return location.reload();
    source = Promise.resolve(after);
    for (const [i, link] of links.entries()) {
      if (link.getAttribute("href") === next[i]) continue;
      // Keep the old styles until the new file is ready to avoid a flash.
      const fresh = link.cloneNode() as HTMLLinkElement;
      fresh.onload = () => link.remove();
      fresh.href = next[i];
      link.after(fresh);
    }
  }

  function connect() {
    const socket = new WebSocket(new URL("/_halftone/dev.js", location.href.replace(/^http/, "ws")));
    socket.onmessage = ({ data }) => {
      const { id, error } = JSON.parse(data);
      if (failed === undefined) overlay(error);
      if (error) return;
      if (current !== undefined && current !== id) void update();
      current = id;
    };
    socket.onclose = () => setTimeout(connect, 500);
  }
  connect();
}
