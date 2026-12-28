import { type BigIntStats, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createBuildCache } from "./build";
import type { ObservabilityRuntime } from "./batteries/observability";
import type { Middleware, RealtimeServer, Site } from "./index";
import { match, type Route } from "./live";
import type { AgentDetector } from "./negotiate";
import { assetPrefix, type Files } from "./render";
import { decodePathname, type RouteManifest } from "./route-match";
import { loadClientResolver, type CompiledRules, type MiddlewareMatcher, type ResolvedConfig } from "./rules";
import type { ClientInfo } from "./shared/request-scope";

// Retain directory listings and check each known file without rescanning or sorting the tree.
export function inputChanges(root: string, getDistDir?: () => string) {
  const isWin = process.platform === "win32";
  const inputs = new Map<string, { stat?: BigIntStats; hash?: bigint | number; children?: Set<string> }>();
  inputs.set(root, { children: new Set() });

  let changed = new Set<string>();
  const remove = (path: string) => {
    inputs.get(path)?.children?.forEach(remove);
    inputs.delete(path);
    changed.add(path);
  };
  const fileHash = (path: string) => {
    try {
      return Bun.hash(readFileSync(path));
    } catch {
      return undefined;
    }
  };

  return () => {
    const distPath = (getDistDir ? resolve(root, getDistDir()) : resolve(root, "dist")).replaceAll("\\", "/");
    for (const [path, input] of inputs) {
      const current = statSync(path, { bigint: true, throwIfNoEntry: false }),
        old = input.stat;
      const isDir = !!current?.isDirectory();
      const statSame =
        old?.ino === current?.ino &&
        old?.size === current?.size &&
        old?.nlink === current?.nlink &&
        old?.mode === current?.mode &&
        old?.mtimeNs === current?.mtimeNs &&
        old?.ctimeNs === current?.ctimeNs;
      if (statSame) {
        if (!isWin) continue;
        if (!isDir) {
          if (!current) continue;
          const h = fileHash(path);
          if (h === input.hash) continue;
          input.hash = h;
          changed.add(path);
          continue;
        }
      }
      if ((!input.children && isDir) || (input.children && current && !isDir)) {
        const parent = dirname(path);
        if (parent !== path && inputs.has(parent)) changed.add(parent);
        changed.add(path);
        if (isDir) {
          input.children = new Set();
        } else {
          input.children!.forEach(remove);
          delete input.children;
        }
      }
      if (input.children) {
        const next = new Set<string>();
        for (const entry of isDir ? readdirSync(path, { withFileTypes: true }) : []) {
          const name = entry.name;

          if (
            name === "node_modules" ||
            name === ".git" ||
            name === ".DS_Store" ||
            (path === root && (name === ".bloodjet" || name === "bloodjet-env.d.ts")) ||
            /\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?$/i.test(name)
          )
            continue;
          const isChildDir = entry.isDirectory();
          const child = path + "/" + name;
          const ignoredRootDir =
            path === root && (name === "dist" || name === ".vercel" || name.startsWith(".bloodjet-"));
          if (isChildDir && (child.replaceAll("\\", "/") === distPath || ignoredRootDir)) continue;
          next.add(child);
          if (input.children.delete(child)) {
            if (isChildDir === !!inputs.get(child)?.children) continue;
            remove(child);
          }
          changed.add(path);
          changed.add(child);
          inputs.set(child, isChildDir ? { children: new Set() } : {});
        }
        if (input.children.size) changed.add(path);
        input.children.forEach(remove);
        input.children = next;
      } else {
        changed.add(path);
        if (isWin && current) input.hash = fileHash(path);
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
  routes: Route[];
  graph: Bun.ModuleGraph;
  rendering: number;
  config: ResolvedConfig;
  rules: CompiledRules;
  preview: boolean;
  origin?: string;
  detector: AgentDetector | null;
  middleware?: Middleware;
  mwMatches: MiddlewareMatcher | null;
  routeManifest?: RouteManifest;
  realtime?: RealtimeServer;
  resolveClient: (req: Request, peerIp?: string) => ClientInfo;
  images?: Site["images"];
  imageHandler?: (req: Request) => Promise<Response>;
  observability?: Site["observability"];
  navigation: boolean;
};
export type BuildInfo = { ms: number; changed: string[]; initial: boolean };

export function devSite(
  root: string,
  onBuild?: (info: BuildInfo) => void,
  getObs?: (
    config?: Site["observability"],
  ) => ObservabilityRuntime | Promise<ObservabilityRuntime | undefined> | undefined,
) {
  const session = new Bun.ModuleGraph();
  const cache = createBuildCache();
  const previous: Files = new Map();
  let distDir = "dist";
  let valid = false;
  let pub = 0;
  let publicTouched = false;
  const poll = inputChanges(root, () => distDir);
  let current: Snapshot | undefined, pending: Promise<Snapshot> | undefined, failure: { error: unknown } | undefined;

  async function refresh(retry: boolean) {
    let changed = poll();
    if (valid && current && !changed.size) return current;
    if (failure && !changed.size && !retry) throw failure.error;
    failure = undefined;
    const normRoot = root.replaceAll("\\", "/");
    const isPublic = (path: string) => {
      const p = path.replaceAll("\\", "/");
      return p === normRoot + "/public" || p.startsWith(normRoot + "/public/");
    };
    const initial = !current;
    const edited = new Set<string>();
    const prefix = root.endsWith("/") ? root : root + "/";
    const started = performance.now();

    for (let attempt = 0; attempt < 3; attempt++) {
      for (const path of changed) {
        if (path !== root) edited.add(path.startsWith(prefix) ? path.slice(prefix.length) : path);
      }
      if (current && [...changed].some(isPublic)) publicTouched = true;
      const graph = session.run(() => new Bun.ModuleGraph());
      try {
        const { compile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
        const { loadSite } = await graph.import<typeof import("./render")>(import.meta.dir + "/render.tsx");
        const { serverRoutes } = await graph.import<typeof import("./live")>(import.meta.dir + "/live.ts");
        const files = await graph.run(compile, root, { cache, changed: valid ? changed : undefined });
        const {
          config,
          rules,
          preview,
          origin,
          detector,
          middleware,
          mwMatches,
          routeManifest,
          realtime,
          images,
          observability,
          navigation,
        } = await graph.run(loadSite, root);
        const imageHandler =
          images && !images.loader
            ? (await import("./image-route")).createImageRoute({
                cacheDir: resolve(root, ".bloodjet-cache/remote-images"),
                ...images,
              })
            : undefined;
        distDir = config.distDir;
        const obs = await getObs?.(observability);
        const routes = await graph.run(serverRoutes, root, files, true, undefined, obs);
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
        const resolveClient = await loadClientResolver(config.trustProxy);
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
          routeManifest,
          realtime,
          resolveClient,
          images,
          imageHandler,
          observability,
          navigation,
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
    render(snapshot: Snapshot, path: string, req: Request, client?: ClientInfo) {
      const found = match(snapshot.routes, path);
      const dec = path.includes("%") ? decodePathname(path) : null;
      const cleanPath = dec && !dec.hasSlash ? dec.normalized : path;
      const staticMatch =
        snapshot.files.has(cleanPath) ||
        snapshot.files.has(
          snapshot.config.trailingSlash
            ? cleanPath + "index.html"
            : cleanPath === "/"
              ? "/index.html"
              : cleanPath + "/index.html",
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
        .run(async () => handler(req, found.params, undefined, client))
        .then(
          (response) => {
            if (!response.headers.has("X-Accel-Buffering") || !response.body) {
              done();
              return response;
            }
            const body = response.body.pipeThrough(new TransformStream({ flush: done, cancel: done } as Transformer));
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

export function liveReload(devUrl = "/_bloodjet/dev.js") {
  const page = document.documentElement;
  const failed = page.dataset.bloodjetError;
  const assetBase = devUrl.slice(0, -6);
  const [visit] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  let current = failed ?? (visit?.serverTiming?.find(({ name }) => name === "bloodjet")?.description || undefined);
  const parse = (html: string) => new DOMParser().parseFromString(html, "text/html").documentElement;
  const parsed = page.cloneNode(true) as HTMLElement;
  const activeTheme = (globalThis as { __bloodjetTheme?: { attr?: string } }).__bloodjetTheme;
  if (activeTheme) {
    parsed.removeAttribute("style");
    parsed.removeAttribute("class");
    if (activeTheme.attr) parsed.removeAttribute(activeTheme.attr);
  }
  let source = fetch(location.href, { cache: "only-if-cached", mode: "same-origin" })
    .then(async (res) => (res.ok ? parse(await res.text()) : parsed))
    .catch(() => parsed);

  function styleError(box: HTMLElement) {
    box.style.cssText =
      "all:initial;position:fixed;inset:0;z-index:2147483647;margin:0;padding:clamp(22px,6vw,96px);overflow:auto;" +
      "scrollbar-color:#ff6983 #170d14;background:#170d14;color:#fffaf3;border-top:5px solid #bd002c;" +
      "font:15px/1.7 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;text-align:start";
    box.tabIndex = 0;
    box.role = "alert";
    const raw = (box.textContent ?? "").trimEnd();
    const lines = raw.split(/\n\s*\n/)[0].split("\n");
    const message = lines.find((line) => /^\s*(?:\w*Error|error):/i.test(line)) ?? lines[0];
    const locationText = lines.find((line) => /:\d+:\d+\)?\s*$/.test(line))?.trim();
    const caret = lines.findIndex((line) => /^\s*\^+/.test(line));
    const sourceLine = caret > 0 ? lines.slice(caret - 1, caret + 1).join("\n") : "";
    const explicitFix = lines.find((line) => /^Fix:\s*/i.test(line))?.replace(/^Fix:\s*/i, "");
    const fix =
      explicitFix ??
      (/closing.*tag/i.test(message)
        ? "Use the same tag name on both sides of this element."
        : /cannot find|could not resolve|module not found/i.test(message)
          ? "Check the import path and filename casing. For a package, check package.json and run bun install."
          : /maxClientBytes|maxTransferBytes/.test(message)
            ? "Check the page sizes in the build report. Move optional code into a deferred island."
            : /syntax|expected|unexpected|unterminated/i.test(message)
              ? "Check the marked expression and the line above it for an unclosed tag, quote or bracket."
              : /is not defined|can't find variable/i.test(message)
                ? "Check the name and its import in this file."
                : "Start at the first frame in your project. Save your changes to rebuild.");
    box.textContent = "";
    function row(text: string, css: string) {
      const node = document.createElement("span");
      node.style.cssText = "display:block;max-width:75rem;margin:0 auto 18px;" + css;
      node.textContent = text;
      box.append(node);
      return node;
    }
    row("Bloodjet  /  Development error", "color:#ff6983;font-weight:700");
    row(message.trim(), "font:750 clamp(24px,3vw,44px)/1.15 system-ui;letter-spacing:-.04em");
    if (locationText) row(locationText, "color:#ffb4c1");
    if (sourceLine) {
      const block = row(
        sourceLine,
        "padding:16px;box-sizing:border-box;border-inline-start:3px solid #ff6983;" +
          "background:#2c1822;overflow:auto;white-space:pre",
      );
      block.tabIndex = 0;
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          const marker = document.createRange();
          marker.selectNodeContents(block);
          marker.setStart(block.firstChild!, sourceLine.indexOf("^", sourceLine.indexOf("\n")));
          block.scrollLeft =
            marker.getBoundingClientRect().left - block.getBoundingClientRect().left - block.clientWidth / 2;
        });
      }
    }
    row(fix, "font:17px/1.55 system-ui");
    row(raw, "border-top:1px solid #ffffff30;padding-top:22px;color:#cec1c5;overflow:auto;white-space:pre").tabIndex =
      0;
  }

  function overlay(error?: string) {
    document.getElementById("bloodjet-error")?.remove();
    if (!error) return;
    const box = document.createElement("pre");
    box.id = "bloodjet-error";
    box.textContent = error;
    styleError(box);
    document.body.append(box);
  }
  if (failed !== undefined) styleError(document.querySelector("pre")!);

  const styles = (root: Element) => [
    ...root.querySelectorAll<HTMLLinkElement | HTMLStyleElement>(
      `link[rel="stylesheet"][href^="${assetBase}"],style[data-bloodjet-css]`,
    ),
  ];
  function blankStyleNode(el: HTMLLinkElement | HTMLStyleElement) {
    if (el.tagName === "STYLE") {
      el.textContent = "";
      el.setAttribute("data-bloodjet-css", "");
    } else {
      (el as HTMLLinkElement).href = "";
    }
  }
  const hasPublicStyle = () => !!page.querySelector(`link[rel="stylesheet"][href^="/"]:not([href^="${assetBase}"])`);
  const entryEl = (root: Element) =>
    [
      ...root.querySelectorAll<HTMLScriptElement>(`script[type="module"][src^="${assetBase}"]:not([src$="/dev.js"])`),
    ].find((el) => !el.hasAttribute("data-bj-nav")) ?? null;
  const entry = (root: Element) => entryEl(root)?.getAttribute("src");
  const attrSignature = (el: Element) =>
    [...el.attributes]
      .map((attr) => `${attr.name}=${attr.value}`)
      .sort()
      .join("\0");

  function outline(r: HTMLElement) {
    const copy = r.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll("[data-island],[data-bj-p],noscript")) {
      el.textContent = "";
      el.removeAttribute("data-props");
    }
    if (typeof document.createTreeWalker === "function") {
      const walker = document.createTreeWalker(copy, 128);
      const ranges: [Node, Node][] = [];
      const stack: Node[] = [];
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = (node as Comment).data;
        if (text.startsWith("$i:")) stack.push(node);
        else if (text === "/$i" && stack.length) ranges.push([stack.pop()!, node]);
      }
      for (const [start, end] of ranges) {
        while (start.nextSibling && start.nextSibling !== end) start.nextSibling.remove();
      }
    }
    for (const el of styles(copy)) blankStyleNode(el);
    for (const el of copy.querySelectorAll(`[src^="${assetBase}"][type="module"]`)) el.removeAttribute("src");
    for (const el of copy.querySelectorAll('link[rel="modulepreload"]')) el.remove();
    return copy.outerHTML;
  }
  const headOutline = (r: HTMLElement) => {
    const head = r.querySelector("head");
    if (!head) return "";
    const copy = head.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll("title")) el.remove();
    for (const el of styles(copy)) blankStyleNode(el);
    return copy.outerHTML;
  };

  function patchBody(before: HTMLElement, after: HTMLElement) {
    const nextBody = after.querySelector("body");
    if (
      !nextBody ||
      !document.body ||
      attrSignature(before) !== attrSignature(after) ||
      headOutline(before) !== headOutline(after)
    )
      return false;
    if (
      page.querySelector("[data-island],[data-bj-p]") ||
      after.querySelector("[data-island],[data-bj-p]") ||
      document.body.querySelector("script") ||
      nextBody.querySelector("script")
    ) {
      return false;
    }
    const nextTitle = after.querySelector("title")?.textContent;
    if (nextTitle != null && document.title !== nextTitle) document.title = nextTitle;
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
  let activeSocket: WebSocket | undefined;

  function forwardClientError(text: string) {
    if (activeSocket?.readyState === 1 && text) {
      activeSocket.send(JSON.stringify({ clientError: text.slice(0, 800) }));
    }
  }
  if (typeof addEventListener === "function") {
    addEventListener("bloodjet:nav", (ev: Event) => {
      const html = (ev as CustomEvent<{ html?: string }>).detail?.html;
      if (html) source = Promise.resolve(parse(html));
    });
    addEventListener("error", (event: ErrorEvent) => {
      const loc = event.filename ? ` (${event.filename}:${event.lineno}:${event.colno})` : "";
      forwardClientError(event.error?.stack || `${event.message || "Error"}${loc}`);
    });
    addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      forwardClientError(reason?.stack || String(reason ?? "Unhandled rejection"));
    });
  }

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
        if (links.some((el, idx) => el.tagName !== next[idx].tagName)) return location.reload();
        const swapStyles = () =>
          Promise.all(
            links.map((el, idx) => {
              const target = next[idx];
              if (el.tagName === "STYLE") {
                if (el.textContent !== target.textContent) el.textContent = target.textContent;
                el.setAttribute("data-bloodjet-css", target.getAttribute("data-bloodjet-css") || "");
                return;
              }
              const href = target.getAttribute("href")!;
              if (el.getAttribute("href") === href) return;
              return new Promise<void>((done) => {
                const fresh = el.cloneNode() as HTMLLinkElement;
                fresh.onload = () => {
                  el.remove();
                  done();
                };
                fresh.onerror = () => {
                  fresh.remove();
                  done();
                };
                fresh.href = href;
                el.after(fresh);
              });
            }),
          );
        if (outline(before) !== outline(after)) {
          await swapStyles();
          if (!patchBody(before, after)) return location.reload();
          source = Promise.resolve(after);
          continue;
        }
        const script = entry(after);
        if (script !== entry(before)) {
          const { $bloodjet } = globalThis as { $bloodjet?: { update(url: string): Promise<boolean> } };
          if (!script || !(await $bloodjet?.update(script))) return location.reload();
        }
        const nextBuild = after.querySelector('meta[name="bloodjet-build"]')?.getAttribute("content");
        if (nextBuild) page.querySelector('meta[name="bloodjet-build"]')?.setAttribute("content", nextBuild);
        source = Promise.resolve(after);
        if (typeof dispatchEvent === "function") dispatchEvent(new Event("bloodjet:dev-update"));
        await swapStyles();
      } while (queued);
    } finally {
      running = false;
    }
  }

  const connect = () => {
    const socket = new WebSocket(new URL(devUrl, location.href.replace(/^http/, "ws")));
    activeSocket = socket;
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
