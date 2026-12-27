import { type BigIntStats, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createBuildCache } from "./build";
import { match, type Route } from "./live";
import { assetPrefix, type Files, type SiteRuntime } from "./render";

export function inputChanges(root: string, getDistDir?: () => string) {
  const inputs = new Map<string, { stat?: BigIntStats; children?: Set<string> }>([[root, { children: new Set() }]]);
  let changed = new Set<string>();
  const remove = (path: string) => {
    inputs.get(path)?.children?.forEach(remove);
    inputs.delete(path);
    changed.add(path);
  };
  const markParent = (path: string) => {
    const parent = dirname(path);
    if (parent !== path && inputs.has(parent)) changed.add(parent);
    changed.add(path);
  };

  return () => {
    const distPath = getDistDir ? resolve(root, getDistDir()) : root + "/dist";
    for (const [path, input] of inputs) {
      const current = statSync(path, { bigint: true, throwIfNoEntry: false }),
        old = input.stat;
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
        markParent(path);
        input.children = new Set();
      } else if (input.children && current && !isDir) {
        markParent(path);
        input.children.forEach(remove);
        delete input.children;
      }
      if (input.children) {
        const next = new Set<string>();
        for (const entry of isDir ? readdirSync(path, { withFileTypes: true }) : []) {
          const name = entry.name;
          if (name === "node_modules" || name === ".git" || name === ".DS_Store") continue;
          const directory = entry.isDirectory(),
            child = path + "/" + name;
          if (
            directory &&
            (child === distPath ||
              (path === root && (name === "dist" || name === ".vercel" || name.startsWith(".bloodjet-"))))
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
      } else changed.add(path);
      input.stat = current;
    }
    const updates = changed;
    changed = new Set<string>();
    return updates;
  };
}

export type Snapshot = SiteRuntime & {
  id: string;
  pub: number;
  files: Files;
  graph: Bun.ModuleGraph;
  routes: Route[];
  rendering: number;
};
export type BuildInfo = { ms: number; changed: string[]; initial: boolean };

export function devSite(root: string, onBuild?: (info: BuildInfo) => void) {
  const session = new Bun.ModuleGraph(),
    cache = createBuildCache(),
    previous: Files = new Map();
  let distDir = "dist",
    valid = false,
    pub = 0,
    publicTouched = false;
  const poll = inputChanges(root, () => distDir);
  let current: Snapshot | undefined, pending: Promise<Snapshot> | undefined, failure: { error: unknown } | undefined;

  async function refresh(retry: boolean) {
    let changed = poll();
    if (valid && current && !changed.size) return current;
    if (failure && !changed.size && !retry) throw failure.error;
    failure = undefined;
    const isPublic = (p: string) => p === root + "/public" || p.startsWith(root + "/public/");
    const initial = !current,
      edited = new Set<string>(),
      prefix = root.endsWith("/") ? root : root + "/";
    const started = performance.now();
    for (let attempt = 0; attempt < 3; attempt++) {
      for (const p of changed) if (p !== root) edited.add(p.startsWith(prefix) ? p.slice(prefix.length) : p);
      if (current && [...changed].some(isPublic)) publicTouched = true;
      const graph = session.run(() => new Bun.ModuleGraph());
      try {
        const { compile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
        const { loadSite } = await graph.import<typeof import("./render")>(import.meta.dir + "/render.tsx");
        const { serverRoutes } = await graph.import<typeof import("./live")>(import.meta.dir + "/live.ts");
        const files = await graph.run(compile, root, { cache, changed: valid ? changed : undefined });
        const { config, rules, preview, origin, detector, middleware, mwMatches } = await graph.run(loadSite, root);
        distDir = config.distDir;
        const routes = await graph.run(serverRoutes, root, files);
        changed = poll();
        valid = true;
        if (changed.size) continue;
        if (publicTouched) {
          pub++;
          publicTouched = false;
        }
        previous.clear();
        if (current) {
          const prevPrefix = current.config.localAssetPrefix;
          for (const [p, f] of current.files) if (p.startsWith(prevPrefix) && !files.has(p)) previous.set(p, f);
          if (current.routes.length && !current.rendering) current.graph.dispose();
        }
        current = {
          id: Bun.randomUUIDv7(),
          pub,
          files,
          routes,
          graph,
          rendering: 0,
          config,
          rules,
          preview,
          origin,
          detector,
          middleware,
          mwMatches,
        };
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
      if (path.startsWith(current?.config.localAssetPrefix ?? assetPrefix))
        return current?.files.get(path) ?? previous.get(path);
    },
    build: () => (failure ? "" : (current?.id ?? "")),
    load: () => (pending ??= refresh(true).finally(() => (pending = undefined))),
    check: () => (pending ??= refresh(false).finally(() => (pending = undefined))),
    render(snapshot: Snapshot, path: string, req: Request) {
      const found = match(snapshot.routes, path);
      const staticMatch =
        snapshot.files.has(path) ||
        snapshot.files.has(
          snapshot.config.trailingSlash ? path + "index.html" : path === "/" ? "/index.html" : path + "/index.html",
        );
      if ((found?.route.path.includes(":") || found?.route.path.includes("*")) && staticMatch) return;
      const handler = found?.route.methods[req.method === "HEAD" ? "GET" : req.method];
      if (!handler) return;
      snapshot.rendering++;
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        snapshot.rendering--;
        if (!snapshot.rendering && snapshot !== current) snapshot.graph.dispose();
      };
      return snapshot.graph
        .run(async () => handler(req, found.params))
        .then(
          (response) => {
            if (!response.headers.has("X-Accel-Buffering") || !response.body) {
              done();
              return response;
            }
            return new Response(
              response.body.pipeThrough(new TransformStream({ flush: done, cancel: done } as Transformer)),
              response,
            );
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

export function liveReload(devUrl = "/_bloodjet/dev.js") {
  const page = document.documentElement,
    failed = page.dataset.bloodjetError;
  const [visit] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  let current = failed ?? (visit?.serverTiming?.find(({ name }) => name === "bloodjet")?.description || undefined);
  const parse = (html: string) => new DOMParser().parseFromString(html, "text/html").documentElement;
  const parsed = page.cloneNode(true) as HTMLElement;
  let source = fetch(location.href, { cache: "only-if-cached", mode: "same-origin" })
    .then(async (res) => (res.ok ? parse(await res.text()) : parsed))
    .catch(() => parsed);

  function styleError(box: HTMLElement) {
    box.style.cssText =
      "all:initial;position:fixed;inset:0;z-index:2147483647;margin:0;padding:clamp(18px,5vw,72px);overflow:auto;background:#10090c;color:#fff4e7;border-top:5px solid #ff394b;font:14px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;text-align:left";
    const h = document.createElement("strong");
    h.style.cssText = "display:block;margin-bottom:24px;color:#ff394b;font:700 22px/1.2 system-ui";
    h.textContent = "Bloodjet · Development error";
    box.prepend(h);
  }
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
  if (failed !== undefined) styleError(document.querySelector("pre")!);

  const styles = (r: Element) => [
    ...r.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href^="/_bloodjet/"]'),
  ];
  const hasPublicStyle = () => !!page.querySelector('link[rel="stylesheet"][href^="/"]:not([href^="/_bloodjet/"])');
  const entry = (r: Element) =>
    r.querySelector('script[type="module"][src^="/_bloodjet/"]:not([src$="/dev.js"])')?.getAttribute("src");

  function outline(r: HTMLElement) {
    const copy = r.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll("[data-island],noscript")) el.textContent = "";
    for (const el of styles(copy)) el.href = "";
    for (const el of copy.querySelectorAll('[src^="/_bloodjet/"][type="module"]')) el.removeAttribute("src");
    for (const el of copy.querySelectorAll('link[rel="modulepreload"]')) el.remove();
    return copy.outerHTML;
  }
  const headOutline = (r: HTMLElement) => {
    const head = r.querySelector("head");
    if (!head) return "";
    const copy = head.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll("title")) el.remove();
    return copy.outerHTML;
  };
  const attrSig = (el: Element) =>
    [...el.attributes]
      .map((a) => `${a.name}=${a.value}`)
      .sort()
      .join("\0");

  function patchBody(before: HTMLElement, after: HTMLElement) {
    const nextBody = after.querySelector("body");
    if (!nextBody || !document.body || attrSig(before) !== attrSig(after) || headOutline(before) !== headOutline(after))
      return false;
    if (
      page.querySelector("[data-island]") ||
      after.querySelector("[data-island]") ||
      document.body.querySelector("script") ||
      nextBody.querySelector("script")
    )
      return false;
    const nextTitle = after.querySelector("title")?.textContent;
    if (nextTitle != null && document.title !== nextTitle) document.title = nextTitle;
    for (const a of [...document.body.attributes])
      if (!nextBody.hasAttribute(a.name)) document.body.removeAttribute(a.name);
    for (const a of [...nextBody.attributes])
      if (document.body.getAttribute(a.name) !== a.value) document.body.setAttribute(a.name, a.value);
    document.body.replaceChildren(
      ...[...nextBody.childNodes].map((n) =>
        typeof document.importNode === "function" ? document.importNode(n, true) : n.cloneNode(true),
      ),
    );
    return true;
  }

  let running = false,
    queued = false,
    publicChanged = false,
    lastPub: number | undefined;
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
        const before = await source,
          res = await fetch(location.href);
        if (!res.ok) return location.reload();
        const after = parse(await res.text()),
          links = styles(page),
          next = styles(after);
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

  const connect = () => {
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
  };
  connect();
}
