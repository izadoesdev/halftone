import { type BigIntStats, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assetPrefix, createBuildCache, type Files } from "./build";
import { match, type Route } from "./live";
import { createMiddlewareMatcher, type CompiledRules, type MiddlewareMatcher, type ResolvedConfig } from "./rules";
import type { Middleware } from "./index";
import { createAgentDetector, type AgentDetector } from "./negotiate";
import { isPreviewDeployment } from "./seo";

// Watch events can land after refresh. A directory stamp detects new names but misses in-place
// writes, so retain its listing and check each known file without rescanning or sorting the tree.
export function inputChanges(root: string, getDistDir?: () => string) {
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
    const distPath = getDistDir ? resolve(root, getDistDir()) : root + "/dist";
    // Parents precede children. The iterator also visits directories added during this pass.
    for (const [path, input] of inputs) {
      const current = statSync(path, { bigint: true, throwIfNoEntry: false });
      const old = input.stat;
      if (
        old?.ino === current?.ino &&
        old?.size === current?.size &&
        old?.nlink === current?.nlink &&
        old?.mode === current?.mode &&
        old?.mtimeNs === current?.mtimeNs &&
        old?.ctimeNs === current?.ctimeNs
      )
        continue;
      const isDir = !!current?.isDirectory();
      if (!input.children && isDir) {
        // A tracked file was replaced by a directory within the same timestamp tick.
        const parent = dirname(path);
        if (parent !== path && inputs.has(parent)) changed.add(parent);
        changed.add(path);
        input.children = new Set();
      } else if (input.children && current && !isDir) {
        // A tracked directory was replaced by a regular file within the same timestamp tick.
        const parent = dirname(path);
        if (parent !== path && inputs.has(parent)) changed.add(parent);
        input.children.forEach(remove);
        delete input.children;
        changed.add(path);
      }
      if (input.children) {
        const next = new Set<string>();
        for (const entry of isDir ? readdirSync(path, { withFileTypes: true }) : []) {
          const name = entry.name;
          if (name === "node_modules" || name === ".git" || name === ".DS_Store") continue;
          const directory = entry.isDirectory();
          const child = path + "/" + name;
          if (
            directory &&
            (child === distPath ||
              (path === root &&
                (name === "dist" || name === ".vercel" || name.startsWith(".bloodjet-"))))
          )
            continue;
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

export type Snapshot = {
  id: string;
  pub: number;
  files: Files;
  graph: Bun.ModuleGraph;
  routes: Route[];
  rendering: number;
  config: ResolvedConfig;
  rules: CompiledRules;
  preview: boolean;
  origin?: string;
  detector: AgentDetector | null;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
};

export type BuildInfo = { ms: number; changed: string[]; initial: boolean };

export function devSite(root: string, onBuild?: (info: BuildInfo) => void) {
  // Stopping the server must also cancel any builds or requests still in progress.
  const session = new Bun.ModuleGraph();
  const cache = createBuildCache();
  let distDir = "dist";
  const poll = inputChanges(root, () => distDir);
  let valid = false;
  let pub = 0;
  let publicTouched = false;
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
    const isPublic = (path: string) => path === root + "/public" || path.startsWith(root + "/public/");
    const initial = !current;
    const edited = new Set<string>();
    const prefix = root.endsWith("/") ? root : root + "/";
    const recordChanged = (paths: ReadonlySet<string>) => {
      for (const p of paths) {
        if (p === root) continue;
        edited.add(p.startsWith(prefix) ? p.slice(prefix.length) : p);
      }
    };
    const started = performance.now();
    for (let attempt = 0; attempt < 3; attempt++) {
      recordChanged(changed);
      if (current && [...changed].some(isPublic)) publicTouched = true;
      const graph = session.run(() => new Bun.ModuleGraph());
      try {
        const { compile, loadSite } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
        const { serverRoutes } = await graph.import<typeof import("./live")>(import.meta.dir + "/live.ts");
        const files = await graph.run(compile, root, { cache, changed: valid ? changed : undefined });
        const { site, config, rules } = await graph.run(loadSite, root);
        const preview = isPreviewDeployment(site);
        const origin = site.origin;
        const detector = typeof site.markdown === "object" ? createAgentDetector(site.markdown.userAgentDetection) : null;
        const middleware = site.middleware;
        const mwMatches = middleware ? createMiddlewareMatcher(site.middlewareMatch) : null;
        distDir = config.distDir;
        const routes = await graph.run(serverRoutes, root, files);
        changed = poll();
        valid = true;
        if (changed.size) continue;
        if (publicTouched) {
          pub++;
          publicTouched = false;
        }
        // Pages already open can still request a lazy chunk from the preceding build.
        previous.clear();
        if (current) {
          const prevPrefix = current.config.localAssetPrefix;
          for (const [path, file] of current.files) {
            if (path.startsWith(prevPrefix) && !files.has(path)) previous.set(path, file);
          }
          if (current.routes.length && !current.rendering) current.graph.dispose();
        }
        current = { id: Bun.randomUUIDv7(), pub, files, routes, graph, rendering: 0, config, rules, preview, origin, detector, middleware, mwMatches };
        onBuild?.({ ms: Math.round(performance.now() - started), changed: [...edited].sort(), initial });
        return current;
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
    throw new Error("Site inputs changed during every build. Write generated files in .bloodjet-cache/.");
  }

  return {
    config: () => current?.config,
    rules: () => current?.rules,
    asset(path: string) {
      const prefix = current?.config.localAssetPrefix ?? assetPrefix;
      if (path.startsWith(prefix)) return current?.files.get(path) ?? previous.get(path);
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
      // As in production, a fixed page or public file wins over a pattern.
      const staticMatch =
        snapshot.files.has(path) ||
        (snapshot.config.trailingSlash
          ? snapshot.files.has(path + "index.html")
          : snapshot.files.has(path === "/" ? "/index.html" : path + "/index.html"));
      if ((found?.route.path.includes(":") || found?.route.path.includes("*")) && staticMatch) return;
      const handler = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
      if (!handler) return;
      snapshot.rendering++;
      let finished = false;
      function done() {
        if (finished) return;
        finished = true;
        // Disposing a graph cancels its timers and I/O, including in-flight renders.
        snapshot.rendering--;
        if (!snapshot.rendering && snapshot !== current) snapshot.graph.dispose();
      }
      return snapshot.graph
        .run(async () => handler(req, found.params))
        .then(
          (response) => {
            if (!response.headers.has("X-Accel-Buffering") || !response.body) {
              done();
              return response;
            }
            // A streamed page is still rendering after its response starts.
            const body = response.body.pipeThrough(
              new TransformStream({ flush: done, cancel: done } as Transformer),
            );
            return new Response(body, response);
          },
          (error) => {
            done();
            throw error;
          },
        );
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
export function liveReload(devUrl = "/_bloodjet/dev.js") {
  const page = document.documentElement;
  const failed = page.dataset.bloodjetError;
  const [visit] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  const timing = visit?.serverTiming?.find(({ name }) => name === "bloodjet");
  let current = failed ?? (timing?.description || undefined);
  const parse = (html: string) => new DOMParser().parseFromString(html, "text/html").documentElement;
  // The browser still has the exact HTML it just loaded, unless the response was private.
  const parsed = page.cloneNode(true) as HTMLElement;
  let source = fetch(location.href, { cache: "only-if-cached", mode: "same-origin" })
    .then(async (res) => (res.ok ? parse(await res.text()) : parsed))
    .catch(() => parsed);

  function overlay(error?: string) {
    document.getElementById("bloodjet-error")?.remove();
    if (!error) return;
    const box = document.createElement("pre");
    box.id = "bloodjet-error";
    box.role = "alert";
    box.textContent = error;
    styleError(box);
    document.body.append(box);
  }
  function styleError(box: HTMLElement) {
    box.style.cssText =
      "all:initial;position:fixed;inset:0;z-index:2147483647;margin:0;padding:clamp(18px,5vw,72px);overflow:auto;background:#10090c;color:#fff4e7;border-top:5px solid #ff394b;font:14px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;text-align:left";
    const heading = document.createElement("strong");
    heading.style.cssText = "display:block;margin-bottom:24px;color:#ff394b;font:700 22px/1.2 system-ui";
    heading.textContent = "Bloodjet · Development error";
    box.prepend(heading);
  }
  if (failed !== undefined) styleError(document.querySelector("pre")!);

  const styles = (root: Element) => [
    ...root.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href^="/_bloodjet/"]'),
  ];
  const hasPublicStyle = () =>
    !!page.querySelector('link[rel="stylesheet"][href^="/"]:not([href^="/_bloodjet/"])');
  const entry = (root: Element) =>
    root.querySelector('script[type="module"][src^="/_bloodjet/"]:not([src$="/dev.js"])')?.getAttribute("src");

  /** The page without the parts that can change in place. */
  function outline(root: HTMLElement) {
    const copy = root.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll("[data-island],noscript")) el.textContent = "";
    for (const el of styles(copy)) el.href = "";
    for (const el of copy.querySelectorAll('[src^="/_bloodjet/"][type="module"]')) el.removeAttribute("src");
    for (const el of copy.querySelectorAll('link[rel="modulepreload"]')) el.remove();
    return copy.outerHTML;
  }

  function headOutline(root: HTMLElement) {
    const head = root.querySelector("head");
    if (!head) return "";
    const copy = head.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll("title")) el.remove();
    return copy.outerHTML;
  }

  function attrSignature(el: Element) {
    return [...el.attributes]
      .map((a) => `${a.name}=${a.value}`)
      .sort()
      .join("\0");
  }

  /** Fast in-place body DOM patch when head assets/scripts and islands are unaffected. */
  function patchBody(before: HTMLElement, after: HTMLElement) {
    const nextBody = after.querySelector("body");
    if (!nextBody || !document.body) return false;
    if (attrSignature(before) !== attrSignature(after)) return false;
    if (headOutline(before) !== headOutline(after)) return false;
    if (
      page.querySelector("[data-island]") ||
      after.querySelector("[data-island]") ||
      document.body.querySelector("script") ||
      nextBody.querySelector("script")
    ) {
      return false;
    }
    const nextTitle = after.querySelector("title")?.textContent;
    if (nextTitle !== undefined && nextTitle !== null && document.title !== nextTitle) {
      document.title = nextTitle;
    }
    for (const attr of [...document.body.attributes]) {
      if (!nextBody.hasAttribute(attr.name)) document.body.removeAttribute(attr.name);
    }
    for (const attr of [...nextBody.attributes]) {
      if (document.body.getAttribute(attr.name) !== attr.value) {
        document.body.setAttribute(attr.name, attr.value);
      }
    }
    const nodes = [...nextBody.childNodes].map((node) =>
      typeof document.importNode === "function" ? document.importNode(node, true) : node.cloneNode(true),
    );
    document.body.replaceChildren(...nodes);
    return true;
  }

  let running = false;
  let queued = false;
  let publicChanged = false;
  let lastPub: number | undefined;

  async function update() {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      do {
        queued = false;
        const reloadPublic = publicChanged;
        publicChanged = false;
        if (failed !== undefined || (reloadPublic && hasPublicStyle())) return location.reload();
        const before = await source;
        const res = await fetch(location.href);
        if (!res.ok) return location.reload();
        const after = parse(await res.text());
        const links = styles(page);
        const next = styles(after);
        if (next.length !== links.length) return location.reload();
        if (outline(before) !== outline(after)) {
          if (!patchBody(before, after)) return location.reload();
          source = Promise.resolve(after);
          continue;
        }
        const script = entry(after);
        if (script !== entry(before)) {
          const { $bloodjet } = globalThis as { $bloodjet?: { update(url: string): Promise<boolean> } };
          if (!script || !(await $bloodjet?.update(script))) return location.reload();
        }
        source = Promise.resolve(after);
        for (const [i, link] of links.entries()) {
          const href = next[i].getAttribute("href")!;
          if (link.getAttribute("href") === href) continue;
          // Keep the old styles until the new file is ready to avoid a flash.
          const fresh = link.cloneNode() as HTMLLinkElement;
          fresh.onload = () => link.remove();
          fresh.href = href;
          link.after(fresh);
        }
      } while (queued);
    } finally {
      running = false;
    }
  }

  function connect() {
    const socket = new WebSocket(new URL(devUrl, location.href.replace(/^http/, "ws")));
    socket.onmessage = ({ data }) => {
      const { id, pub, error } = JSON.parse(data);
      if (failed === undefined) overlay(error);
      if (error) return;
      if (lastPub !== undefined && pub !== undefined && pub !== lastPub) publicChanged = true;
      lastPub = pub;
      if (current !== undefined && current !== id) void update();
      current = id;
    };
    socket.onclose = () => setTimeout(connect, 500);
  }
  connect();
}
