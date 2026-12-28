import { realpathSync, statSync } from "node:fs";
import { cp, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { hash } from "./cache";
import { extractBakedIdempotencyKeys } from "./shared/request-scope";
import { createImageCache, media } from "./images";
import type { Layout, Page } from "./index";
import { routeShape } from "./route-match";
import { toMarkdownPath } from "./negotiate";
import { clientPropsDecoder } from "./props";
import { reactCompatPlugin } from "./compat";
import { secretGuard } from "./internal";
import { refreshBundle, refreshRuntime } from "./refresh";
import { scanNonPunct } from "./jsx-precompile";
import { serverOnlyPlugin } from "./server-only";
import {
  assetPrefix,
  document,
  errorOutputs,
  errorPages,
  filename,
  loadSite,
  manifestPath,
  mapPool,
  resolvePageMeta,
  type CachedPage,
  type Client,
  type Files,
  type Manifest,
} from "./render";
import { registeredClients } from "./internal";
import { scanEndpoints } from "./live";
import { reportBuild } from "./report";
import { isPublicMiddleware } from "./rules";
import { buildSummary } from "./terminal";
import { buildCanonicalUrl, isNoindex, resolveMetadata, serializeManifest } from "./seo";
import { expandRoutePattern, generateRobotsTxt, generateSitemaps, type SitemapEntry } from "./sitemaps";

export { cacheJSON } from "./cache";

const PREACT_IMPORTS = 'import { Component, hydrate } from "preact";import { jsx } from "preact/jsx-runtime";';
const SCOPE_CLASS = "class $s extends Component{render(){return(this.__m??=[this.props.p,0]),this.props.c}}";

// Preact 11 parentDom adapter that hydrates/renders strictly between two HTML comment markers.
const ISLAND_ROOT_HELPER = [
  "const $f=(s,e)=>{const p=s.parentNode;return{",
  "nodeType:1,namespaceURI:p.namespaceURI,",
  "get firstChild(){return s.nextSibling===e?null:s.nextSibling},",
  "get childNodes(){const a=[];for(let n=s.nextSibling;n&&n!==e;n=n.nextSibling)a.push(n);return a},",
  "insertBefore(n,r){return p.insertBefore(n,r?.parentNode===p?r:e)}}};",
].join("");

// Walks comment markers <!--$i:id:propIdx:scope:bag-->...<!--/$i--> in one pass (islands never nest markers).
const findIslandsHelper = (live: boolean) =>
  `const $g=r=>{const o={},w=document.createTreeWalker(r,128);let n,c;while(n=w.nextNode()){const d=n.data;if(d[0]=="$"&&d[1]=="i")c=[n,...d.slice(3).split(":")];else if(d=="/$i"&&c){(o[c[1]]||=[]).push([c[0],n,+c[2],c[3]${live ? ',c[4]||""' : ""}]);c=0}}return o};`;

export function detectEnhanceWantsProps(src: string): boolean {
  // Replace comments, strings, templates, and regexes with spaces so only real code tokens remain.
  let clean = "";
  let prevTok = "";
  for (let i = 0; i < src.length; ) {
    const ch = src[i];
    const step = scanNonPunct(src, i, src.length, prevTok);
    if (step) {
      const [nextI, nextTok] = step;
      const isCodeWord = ch !== '"' && ch !== "\x27" && ch !== "`" && ch !== "/";
      clean += isCodeWord ? src.slice(i, nextI) : " ".repeat(nextI - i);
      prevTok = nextTok;
      i = nextI;
      continue;
    }
    clean += ch;
    if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n") prevTok = ch;
    i++;
  }
  if (/\barguments\b/.test(clean)) return true;
  const defaults = [...clean.matchAll(/\bexport\s+default\b/g)];
  if (defaults.length !== 1) return true;
  let pos = defaults[0].index! + defaults[0][0].length;
  const rest = clean.slice(pos);
  const asyncMatch = /^\s*(?:async\s+)?/.exec(rest)!;
  pos += asyncMatch[0].length;

  // Check a parenthesized parameter list: must have no nested (), {}, [], comments, commas, or rest params.
  const checkParenParams = (openIdx: number): number | null => {
    const closeIdx = clean.indexOf(")", openIdx + 1);
    if (closeIdx === -1) return null;
    const rawParams = src.slice(openIdx + 1, closeIdx);
    const cleanParams = clean.slice(openIdx + 1, closeIdx);
    if (rawParams.includes("//") || rawParams.includes("/*")) return null;
    if (/[({[\],]|\.\.\./.test(cleanParams)) return null;
    return closeIdx;
  };

  const afterAsync = clean.slice(pos);
  const fnHead = /^function(?:\s+[A-Za-z_$][\w$]*)?\s*\(/.exec(afterAsync);
  if (fnHead) {
    return checkParenParams(pos + fnHead[0].length - 1) === null;
  }
  if (afterAsync[0] === "(") {
    const closeIdx = checkParenParams(pos);
    if (closeIdx === null) return true;
    const afterParen = clean.slice(closeIdx + 1);
    return !/^\s*(?::[^(=>{}]+)?=>/.test(afterParen);
  }
  if (/^[A-Za-z_$][\w$]*\s*=>/.test(afterAsync)) return false;
  return true;
}

function bootstrap(entry: string, clients: Client[], live = false, ids?: (number | string)[]) {
  const modules: Record<string, string> = {};
  const hasPreact = clients.some((c) => c.mode !== "enhance");
  const hasLoad = clients.some((c) => c.mode === "load");
  const hasOnly = clients.some((c) => c.mode === "only");
  const hasEnhanceProps = clients.some((c) => c.mode === "enhance" && c.wantsProps !== false);
  const hasEagerPreact = hasLoad || hasOnly;
  const needsProps = hasPreact || hasEnhanceProps;
  const eagerDecode = clients.some((c) => c.typed && (c.mode !== "enhance" || c.wantsProps !== false));
  const lazyDecode = live && needsProps && !eagerDecode;
  const preactFns = [...(hasLoad ? ["hydrate"] : []), ...(hasOnly ? ["render"] : [])];

  let imports = preactFns.length
    ? `import { Component, ${preactFns.join(", ")} } from "preact";import { jsx } from "preact/jsx-runtime";`
    : "";

  let decodeDecl = "";
  if (eagerDecode) {
    decodeDecl = clientPropsDecoder;
  } else if (lazyDecode) {
    const decFile = `${entry}.props.js`;
    modules[decFile] = `${clientPropsDecoder}export default $d;`;
    const decSpec = JSON.stringify(decFile);
    decodeDecl = `const $d=s=>s.includes('"$t"')?import(${decSpec}).then(m=>m.default(s)):JSON.parse(s);`;
  }

  const parseFn = eagerDecode || lazyDecode ? "$d" : "JSON.parse";
  const bagsHelper = !hasPreact
    ? ""
    : live
      ? `const $b={},$lb=r=>{for(const s of r.querySelectorAll("template[data-bj-p]")){$b[s.dataset.bjP]=${parseFn}(s.dataset.props);s.remove()}};`
      : `let $t=document.querySelector("template[data-bj-p]"),$p=$t?${parseFn}($t.dataset.props):[];$t&&$t.remove();`;

  const seenHelper = live && hasPreact ? "const $h=new WeakSet();" : "";
  const hasLazyPreact = clients.some((c) => c.mode !== "enhance" && c.mode !== "load" && c.mode !== "only");
  const runHelper =
    !hasPreact || (!live && !hasLazyPreact)
      ? ""
      : lazyDecode
        ? `const $r=(m,f)=>{if($h.has(m[0]))return;$h.add(m[0]);const g=a=>{try{f(m,a?a[m[2]]:{})}catch(x){console.error(x)}},b=$b[m[4]];b?.then?b.then(g,console.error):g(b)};`
        : live
          ? `const $r=(m,f)=>{if($h.has(m[0]))return;$h.add(m[0]);try{const b=$b[m[4]];f(m,b?b[m[2]]:{})}catch(x){console.error(x)}};`
          : `const $r=(m,f)=>{try{f(m,$p[m[2]])}catch(x){console.error(x)}};`;

  const enhancePropsHelper = !hasEnhanceProps
    ? ""
    : lazyDecode
      ? `const $e=(t,f)=>{const e=t.nextElementSibling||t.parentElement,s=t.dataset.props||"{}";t.remove();const g=v=>{try{f(e,v)}catch(x){console.error(x)}},p=${parseFn}(s);p?.then?p.then(g,console.error):g(p)};`
      : `const $e=(t,f)=>{const e=t.nextElementSibling||t.parentElement,s=t.dataset.props||"{}";t.remove();try{f(e,${parseFn}(s))}catch(x){console.error(x)}};`;

  const preamble =
    (hasEagerPreact ? SCOPE_CLASS + ISLAND_ROOT_HELPER : "") +
    (hasPreact ? findIslandsHelper(live) : "") +
    decodeDecl +
    bagsHelper +
    seenHelper +
    runHelper +
    enhancePropsHelper;

  const rootArg = live ? "root" : "document";
  let body = hasPreact ? (live ? `$lb(${rootArg});` : "") + `const $m=$g(${rootArg});` : "";
  const importSpec = (exp: string | undefined, alias: string, spec: string) =>
    exp && exp !== "default" ? `import {${exp} as ${alias}} from ${spec};` : `import ${alias} from ${spec};`;
  for (const [idx, { path, mode, exportName, wantsProps }] of clients.entries()) {
    const domId = ids ? ids[idx] : idx;
    const id = idx;
    const spec = JSON.stringify(path);
    if (mode === "enhance") {
      imports += importSpec(exportName, `C${id}`, spec);
      const sel = `${rootArg}.querySelectorAll('template[data-e="${domId}"]')`;
      if (wantsProps === false) {
        body += `for(const t of ${sel}){const e=t.nextElementSibling||t.parentElement;t.remove();try{C${id}(e)}catch(x){console.error(x)}}`;
      } else {
        body += `for(const t of ${sel})$e(t,C${id});`;
      }
      continue;
    }
    const keyLit = JSON.stringify(domId);
    if (mode === "load" || mode === "only") {
      imports += importSpec(exportName, `C${id}`, spec);
      const pExpr = live || hasLazyPreact ? "p" : "$p[m[2]]";
      const mount =
        mode === "only"
          ? `(()=>{while(m[0].nextSibling&&m[0].nextSibling!==m[1])m[0].nextSibling.remove();` +
            `render(jsx($s,{p:m[3],c:jsx(C${id},${pExpr})}),$f(m[0],m[1]))})()`
          : `hydrate(jsx($s,{p:m[3],c:jsx(C${id},${pExpr})}),$f(m[0],m[1]))`;
      body +=
        live || hasLazyPreact
          ? `for(const m of $m[${keyLit}]||[])$r(m,(m,p)=>${mount});`
          : `for(const m of $m[${keyLit}]||[])try{${mount}}catch(x){console.error(x)}`;
      continue;
    }

    const lazy = `${entry}.${id}.js`;
    modules[lazy] = [
      PREACT_IMPORTS,
      importSpec(exportName, "C", spec),
      SCOPE_CLASS,
      ISLAND_ROOT_HELPER,
      "export default (s,e,sc,p)=>hydrate(jsx($s,{p:sc,c:jsx(C,p)}),$f(s,e));",
    ].join("");

    const lazySpec = JSON.stringify(lazy);
    body +=
      `{const list=$m[${keyLit}]||[];if(list.length){const mount=m=>$r(m,async(m,p)=>{try{` +
      `(await import(${lazySpec})).default(m[0],m[1],m[3],p)}catch(x){console.error(x)}});` +
      `const all=()=>list.forEach(mount);`;
    if (mode === "idle") {
      body += 'if("requestIdleCallback"in window)requestIdleCallback(all,{timeout:1500});else setTimeout(all);}}';
    } else if (mode.startsWith("media:")) {
      const mqStr = JSON.stringify(mode.slice(6));
      body +=
        `const mq=matchMedia(${mqStr});if(mq.matches)all();` +
        `else{const on=e=>{if(e.matches){mq.removeEventListener("change",on);all()}};mq.addEventListener("change",on);}}}`;
    } else {
      body +=
        'if("IntersectionObserver"in window){for(const m of list){const t=[];' +
        "for(let n=m[0].nextSibling;n&&n!==m[1];n=n.nextSibling)if(n.nodeType===1)t.push(n);" +
        "if(!t.length&&m[0].parentElement)t.push(m[0].parentElement);if(!t.length){mount(m);continue}" +
        "const io=new IntersectionObserver(es=>{if(es.some(e=>e.isIntersecting)){io.disconnect();mount(m)}}," +
        '{rootMargin:"200px"});t.forEach(x=>io.observe(x))}}else all();}}';
    }
  }

  // A streamed part calls $mount once its islands are in the document.
  modules[entry] = imports + preamble + (live ? `(globalThis.$mount=root=>{${body}})(document);` : body);
  return modules;
}

type TailwindTracker = { value: boolean; deps: Set<string> };
export type Bundle = { urls: string[]; files: Files; inputs: Set<string>; tailwind?: boolean };
type BundleOptions = {
  root?: string;
  publicAssetPrefix?: string;
  localAssetPrefix?: string;
  define?: Record<string, string>;
  cssSourcemap?: boolean;
  plugins?: Bun.BunPlugin[];
  usedTailwind?: TailwindTracker;
};

function formatBuildError(error: unknown, root: string): Error {
  const list = error instanceof AggregateError && error.errors.length ? error.errors : [error];
  const lines = list.map((item) => {
    const pos = (item as { position?: { file?: string; line?: number; column?: number } })?.position;
    const msg = (item as { message?: string })?.message ?? String(item);
    if (!pos?.file) return msg;
    const normRoot = root.replaceAll("\\", "/");
    const normFile = pos.file.replaceAll("\\", "/");
    const file = normFile.startsWith(normRoot + "/") ? normFile.slice(normRoot.length + 1) : normFile;
    return `${file}:${pos.line ?? 0}:${pos.column ?? 0}: ${msg}`;
  });
  return new Error(`Client bundle failed:\n${lines.join("\n")}`, { cause: error });
}

async function resolveClientExports(root: string, clients: Client[]) {
  const normRoot = root.replaceAll("\\", "/");
  for (const client of clients) {
    const normPath = client.path.replaceAll("\\", "/");
    const rel = normPath.startsWith(normRoot + "/") ? normPath.slice(normRoot.length + 1) : normPath;
    if (client.mode === "enhance") {
      const src = await Bun.file(client.path).text();
      const loader = client.path.endsWith(".tsx")
        ? "tsx"
        : client.path.endsWith(".ts")
          ? "ts"
          : client.path.endsWith(".jsx")
            ? "jsx"
            : "js";
      if (!new Bun.Transpiler({ loader }).scan(src).exports.includes("default")) {
        throw new Error(`Enhance client "${rel}" must have a default export function (element, props) => void.`);
      }
      client.exportName = "default";
      client.wantsProps = detectEnhanceWantsProps(src);
      continue;
    }
    const mod = (await import(client.path)) as Record<string, unknown>;
    if (mod.default === client.ref) {
      client.exportName = "default";
      continue;
    }
    const named = Object.entries(mod).find(([k, v]) => k !== "default" && v === client.ref);
    if (named) {
      client.exportName = named[0];
      continue;
    }
    const cname = client.name || "Component";
    throw new Error(
      `Island "${cname}" in ${rel} is not exported. Export it as default (export default island(import.meta, ${cname})) or by name (export const ${cname} = island(import.meta, ${cname})).`,
    );
  }
}

async function bundle(
  entry: string,
  assets: Record<string, string>,
  code?: Record<string, string>,
  modulePreload = false,
  options?: BundleOptions,
  root = "",
): Promise<Bundle> {
  const pub = options?.publicAssetPrefix ?? assetPrefix;
  const loc = options?.localAssetPrefix ?? assetPrefix;
  const name = "[hash].[ext]";
  let outputs: Bun.BuildArtifact[], metafile: Bun.BuildMetafile | undefined;
  try {
    ({ outputs, metafile } = await Bun.build({
      metafile: true,
      entrypoints: [entry],
      files: { ...assets, ...code },
      modulePreload,
      target: "browser",
      env: "disable",
      define: options?.define,
      plugins: [
        ...(options?.plugins ?? []),
        serverOnlyPlugin(options?.root || root),
        ...(code ? [reactCompatPlugin(root || process.cwd(), "browser")] : []),
      ],
      jsx: { development: false, importSource: "preact" },
      minify: true,
      sourcemap: !code && options?.cssSourcemap ? "external" : "none",
      splitting: !!code,
      external: code ? [] : ["/*"],
      publicPath: pub,
      naming: { entry: name, asset: name, chunk: name },
    }));
  } catch (error) {
    if (!code && root) {
      throw (await import("./styles")).formatCssBuildError(error, root);
    }
    throw formatBuildError(error, root);
  }
  if (!metafile) throw new Error("Missing bundle metadata for " + entry);
  const main = outputs.find((o) => (code ? o.kind === "entry-point" : o.path.endsWith(".css")))!;
  const css = metafile.outputs[main.path].cssBundle,
    eager = new Set([main.path]);
  if (code) {
    for (const path of eager) {
      for (const dep of metafile.outputs[path].imports) {
        if (dep.kind === "import-statement" && metafile.outputs[dep.path]) eager.add(dep.path);
      }
    }
    if (
      !modulePreload &&
      outputs.some(
        (o) =>
          o.kind === "chunk" &&
          !eager.has(o.path) &&
          metafile.outputs[o.path].imports.some((dep) => dep.kind === "import-statement" && !eager.has(dep.path)),
      )
    ) {
      return bundle(entry, assets, code, true, options, root);
    }
  }
  const files: Files = new Map();
  if (outputs.some((item) => item.path.endsWith(".css.map"))) {
    await (await import("./styles")).attachCssMapUrls(outputs, files, css, (path) => loc + path.slice(2));
  } else {
    for (const o of outputs) {
      if (css && o.path.endsWith(".css") && o.path !== css) continue;
      files.set(loc + o.path.slice(2), o);
    }
  }
  const urls = [...eager].map((p) => pub + p.slice(2));
  if (css) urls.unshift(pub + css.slice(2));
  const inputs = new Set(Object.keys(metafile.inputs).map((n) => resolve(n).replaceAll("\\", "/")));
  if (options?.usedTailwind) {
    for (const dep of options.usedTailwind.deps) inputs.add(dep.replaceAll("\\", "/"));
  }
  return { urls, files, inputs, tailwind: options?.usedTailwind?.value };
}

export const createBuildCache = () => ({
  images: createImageCache(),
  bundles: new Map<string, Bundle>(),
  refresh: undefined as Awaited<ReturnType<typeof refreshRuntime>> | undefined,
  pages: new Map<string, CachedPage>(),
  publicFiles: new Map<string, Blob>(),
  styles: undefined as import("./styles").StyleCache | undefined,
  assets: "",
});
type BuildCache = ReturnType<typeof createBuildCache>;

const withNewline = (s: string) => (s.endsWith("\n") ? s : s + "\n");
const textBlob = (s: string, type?: string) => (type ? new Blob([s], { type }) : new Blob([s]));

export async function compile(
  directory: string,
  {
    cache,
    changed,
    report,
    fast,
  }: { cache?: BuildCache; changed?: ReadonlySet<string>; report?: boolean; fast?: boolean } = {},
): Promise<Files> {
  const {
    root,
    entry: siteEntry,
    srcDir,
    routesDir,
    site,
    config,
    preview,
    mwMatches,
    fileRoutes,
  } = await loadSite(directory, !!cache);
  const mwProtects = Boolean(site.middleware && !isPublicMiddleware(site.middleware));
  scanEndpoints(root, srcDir);
  const toLocalKey = (url: string) =>
    url.startsWith(config.publicAssetPrefix)
      ? config.localAssetPrefix + url.slice(config.publicAssetPrefix.length)
      : url;
  const next = cache && createBuildCache();
  const updates = changed ? [...changed].map((p) => p.replaceAll("\\", "/")) : [];
  const before = changed && cache;
  const normRoot = root.replaceAll("\\", "/");
  const reusePublic =
    before &&
    !updates.some((path) => {
      const p = path.replaceAll("\\", "/");
      return p === normRoot + "/public" || p.startsWith(normRoot + "/public/");
    });
  const files: Files = new Map(reusePublic ? before.publicFiles : undefined);
  if (!reusePublic) {
    const realRoot = realpathSync(root);
    const locLow = config.localAssetPrefix.toLowerCase();
    const scanned = [
      ...new Bun.Glob("public/**/*").scanSync({ cwd: root }),
      ...new Bun.Glob("public/.well-known/**/*").scanSync({ cwd: root }),
    ];
    for (const raw of scanned) {
      const name = raw.replaceAll("\\", "/");
      const p = name.slice(6);
      const low = p.toLowerCase();
      const allowed =
        p === "/_headers" ||
        p === "/_redirects" ||
        /^\/\.well-known(?:\/[\w-][\w.-]*)+$/.test(p) ||
        /^\/(?:[\w-]+\/)*[\w-][\w.-]*\.\w+$/.test(p);
      if (
        !allowed ||
        low.startsWith(assetPrefix) ||
        low.startsWith(locLow) ||
        /^\/api\/|\.html$/i.test(p) ||
        Bun.resolveSync("./" + name, realRoot) !== resolve(realRoot, name)
      ) {
        throw new Error(`Invalid public asset path: ${p}`);
      }
      files.set(p, Bun.file(resolve(root, name)));
    }
  }
  if (next) next.publicFiles = new Map(files);

  const assets: Record<string, string> = {};
  for (const [name, data] of Object.entries(site.assets ?? {})) {
    if (!/^(?:[\w-]+\/)*[\w-][\w.-]*\.\w+$/.test(name) || typeof data !== "string")
      throw new Error("Invalid generated asset: " + name);
    assets[root + "/" + name] = data;
    if (srcDir !== root) assets[srcDir + "/" + name] = data;
  }
  for (const [k, v] of [
    ["maxTransferBytes", site.maxTransferBytes],
    ["maxClientBytes", site.maxClientBytes],
  ] as const)
    if (v !== undefined && (!Number.isSafeInteger(v) || v < 0)) throw new Error(`${k} must be a non-negative integer`);
  const budget = site.maxClientBytes;
  const publicDefines = site.env?.publicDefines();
  let stylesModulePromise: Promise<typeof import("./styles")> | undefined;
  const loadStyles = () => (stylesModulePromise ??= import("./styles"));
  let styleCache = before?.styles;
  const getStyleCache = async () => {
    if (!styleCache) styleCache = (await loadStyles()).createStyleCache();
    if (next) next.styles = styleCache;
    return styleCache;
  };
  function mayNeedCssProcessing(rawSource: string): boolean {
    if (
      rawSource.includes("tailwindcss") ||
      /@(?:theme|apply|utility|custom-variant|source|reference|plugin)\b/.test(rawSource)
    ) {
      return true;
    }
    const opens = (rawSource.match(/\{/g) ?? []).length;
    const closes = (rawSource.match(/\}/g) ?? []).length;
    const openParens = (rawSource.match(/\(/g) ?? []).length;
    const closeParens = (rawSource.match(/\)/g) ?? []).length;
    if (opens !== closes || openParens !== closeParens) return true;
    if (rawSource.includes("/*") && !rawSource.includes("*/")) return true;
    if (/(?:^|[{;\n])\s*(?!-)[a-zA-Z_-][a-zA-Z0-9_-]*\s*:\s*[;}]/.test(rawSource)) return true;
    return false;
  }
  const ignoredCssUrlRe = /^(?:\/|#|\/\/|[a-zA-Z][a-zA-Z0-9+.-]*:)/;
  const createCssPlugin = (
    usedTailwind: TailwindTracker,
    cssAssets: import("./styles").CssAssetTracker,
    publicPrefix: string,
    localPrefix: string,
  ): Bun.BunPlugin => ({
    name: "bloodjet-styles",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind !== "url-token") return;
        const rawUrl = args.path.trim();
        if (!rawUrl || ignoredCssUrlRe.test(rawUrl)) return;
        const mod = await loadStyles();
        const cache = await getStyleCache();
        return mod.resolveCssUrlAsset(args, {
          root,
          assets,
          publicPrefix,
          localPrefix,
          tracker: cssAssets,
          cache: cache.assets,
        });
      });
      pluginBuild.onLoad({ filter: /\.css$/ }, async ({ path }) => {
        if (path.includes("/node_modules/")) return;
        const rawSource = assets[path] ?? (await Bun.file(path).text());
        if (!mayNeedCssProcessing(rawSource)) return;
        const mod = await loadStyles();
        const compiled = await mod.processCssFile(path, rawSource, {
          root,
          distDir: config.distDir,
          assets,
          darkMode: site.darkMode,
          getCache: getStyleCache,
          usedTailwind,
        });
        if (compiled !== undefined) return { contents: compiled, loader: "css" };
      });
    },
  });
  const bundleOptions: BundleOptions = {
    root,
    publicAssetPrefix: config.publicAssetPrefix,
    localAssetPrefix: config.localAssetPrefix,
    define: publicDefines,
    cssSourcemap: Boolean(next),
  };
  if (next) next.assets = hash(JSON.stringify([assets, bundleOptions, site.darkMode]));
  const reusable =
    before &&
    before.assets === next?.assets &&
    !updates.some(
      (p) =>
        /\/(?:[jt]sconfig\.json|package\.json|bunfig\.toml)$/.test(p) ||
        statSync(p, { throwIfNoEntry: false })?.isDirectory(),
    );
  const bundles = new Map<string, Promise<string[]>>();
  const link = (entry: string, clients?: Client[], live?: boolean, runtime?: { url: string; shared: string[] }) => {
    const key = clients ? JSON.stringify([clients, live, runtime?.url]) : entry;
    return bundles.getOrInsertComputed(key, async () => {
      const old = reusable && before.bundles.get(key);
      const staleTailwind = Boolean(old && old.tailwind && updates.length > 0);
      const usedTailwind: TailwindTracker = { value: false, deps: new Set() };
      const cssAssets: import("./styles").CssAssetTracker = { files: new Map(), inputs: new Set() };
      const useDevRefresh = Boolean(clients && runtime);
      const plugins = [
        createCssPlugin(
          usedTailwind,
          cssAssets,
          useDevRefresh ? assetPrefix : config.publicAssetPrefix,
          useDevRefresh ? assetPrefix : config.localAssetPrefix,
        ),
      ];
      const built =
        old && !staleTailwind && !updates.some((path) => old.inputs.has(path))
          ? old
          : useDevRefresh
            ? await refreshBundle(root, entry, assets, clients!, runtime!, publicDefines, plugins)
            : await bundle(
                entry,
                assets,
                clients && bootstrap(entry, clients, live),
                false,
                { ...bundleOptions, plugins, usedTailwind },
                root,
              );
      if (built !== old) {
        for (const [assetPath, blob] of cssAssets.files) built.files.set(assetPath, blob);
        for (const inputPath of cssAssets.inputs) built.inputs.add(inputPath.replaceAll("\\", "/"));
        if (usedTailwind.value) {
          built.tailwind = true;
          for (const dep of usedTailwind.deps) built.inputs.add(dep.replaceAll("\\", "/"));
        }
      }
      next?.bundles.set(key, built);
      for (const [u, f] of built.files) files.set(u, f);
      return built.urls;
    });
  };
  const imageFiles =
    config.publicAssetPrefix === config.localAssetPrefix
      ? files
      : ({ set: (p: string, b: Blob) => files.set(toLocalKey(p), b) } as Files);
  const images = media(root, config.publicAssetPrefix, imageFiles, cache?.images, next?.images, srcDir);
  const resolveStyle = (sp: string) => {
    if (srcDir !== root) {
      const fromSrc = resolve(srcDir, sp);
      if (statSync(fromSrc, { throwIfNoEntry: false })?.isFile()) return fromSrc;
    }
    return resolve(root, sp);
  };
  const entrySource = siteEntry ? (assets[siteEntry] ?? (await Bun.file(siteEntry).text())) : "";
  const needsPageStyles = Boolean(
    site.fonts?.length ||
      site.darkMode ||
      site.inlineStyles ||
      site.layout?.style ||
      Array.isArray(site.style) ||
      site.pages.some((item) => item.fonts?.length || Array.isArray(item.style)) ||
      /(?:from|import)\s+["']\./.test(entrySource),
  );
  const resolvedStyleCache = needsPageStyles ? await getStyleCache() : undefined;
  const pageStyles = needsPageStyles
    ? await (await loadStyles()).createPageStyles({
        root,
        srcDir,
        siteEntry,
        site,
        assets,
        config,
        toLocalKey,
        files,
        resolveStyle,
        link: (target) => link(target),
        getCache: () => resolvedStyleCache!,
      })
    : null;

  const og =
    site.og || site.pages.some((p) => p.og)
      ? (await import("./og")).createSiteOgBuilder(root, site, config, files)
      : undefined;

  const build = {
    og,
    optimize: images.optimize,
    before,
    next,
    changed: changed ? new Set(updates) : undefined,
    config,
    scanCache: new Map<string, string[]>(),
    publicPaths: report ? new Set(files.keys()) : undefined,
    async links(clients: Client[], page: Page, hasPersonal?: boolean, layouts: Layout[] = [], bodyHtml = "") {
      if (clients.length) await resolveClientExports(root, clients);
      const entry = root + "/.bloodjet.js";
      const pageStyleState = pageStyles ? await pageStyles.forPage(page, layouts, bodyHtml) : null;
      const [siteUrls, pageUrls] = pageStyleState
        ? [[], []]
        : await Promise.all([
            site.style ? link(resolveStyle(site.style as string)) : [],
            page.style ? link(resolveStyle(page.style as string)) : [],
          ]);
      const orderUrls = pageStyleState
        ? pageStyleState.order
        : (islandUrls: string[]) => [
            ...new Set([
              ...siteUrls,
              ...islandUrls.filter((url) => url.endsWith(".css")),
              ...pageUrls,
              ...islandUrls.filter((url) => !url.endsWith(".css")),
            ]),
          ];
      const urls = orderUrls(clients.length ? await link(entry, clients, !!(page.render || hasPersonal)) : []);
      let devUrls: string[] | undefined;
      if (next && config.publicAssetPrefix === assetPrefix && clients.some((c) => c.mode !== "enhance")) {
        next.refresh ??= await (cache.refresh ?? refreshRuntime(root));
        files.set(next.refresh.url, next.refresh.file);
        const devResult = await link(entry, clients, true, next.refresh);
        if (devResult.length) devUrls = orderUrls(devResult);
      }
      const inlineCss = pageStyleState ? await pageStyleState.inlineFor(devUrls ?? urls) : undefined;
      return {
        urls,
        dev: devUrls,
        darkHead: pageStyleState?.darkHead,
        fontHead: pageStyleState?.fontHead,
        inlineCss,
      };
    },
  };

  let telemetryUrl: string | undefined;
  const clientOpt = typeof site.observability === "object" ? site.observability?.client : undefined;
  if (clientOpt) {
    const { buildTelemetry } = await import("./batteries/observability");
    telemetryUrl = (await buildTelemetry(root, clientOpt, assets, bundle, bundleOptions, files, toLocalKey)).url;
  }
  const manifest: Manifest = { routes: {}, assets: {}, ...(telemetryUrl ? { telemetry: telemetryUrl } : {}) },
    paths = new Map<string, number>(),
    shapes = new Map<string, string>(),
    ciShapes = new Map<string, string>(),
    patterns: Files = new Map();
  const validatedPages = site.pages.map((page) => {
    const output = filename(page.path);
    const shape = routeShape(page.path);
    const twin = shapes.get(shape);
    if (twin === page.path) throw new Error(`Duplicate route: ${page.path}`);
    if (twin) throw new Error(`${twin} and ${page.path} match the same addresses`);
    const low = shape.normalize("NFC").toLowerCase();
    const ciTwin = ciShapes.get(low);
    if (ciTwin) throw new Error(`Case-insensitive route clash: ${ciTwin} and ${page.path}`);
    shapes.set(shape, page.path);
    ciShapes.set(low, page.path);
    if (page.revalidate !== undefined && !(page.render && page.revalidate > 0))
      throw new Error(`${page.path} needs render and a positive number of seconds to use revalidate`);
    if ((page.action || output.includes("[")) && !page.render)
      throw new Error(`${page.path} needs render to use an action or a [name] segment`);
    return { page, output };
  });

  const maxConcurrency = Math.max(1, Math.min(32, validatedPages.length || 1));
  await mapPool(validatedPages, maxConcurrency, async ({ page, output }) => {
    const built = await document(root, site, page, manifest, build);
    if (!built.blob) throw new Error("Missing static document");
    if (!page.render && extractBakedIdempotencyKeys(await built.blob.text()).length > 0) {
      throw new Error(
        `Static page ${page.path} embeds a fixed _idempotency key in shared HTML — every visitor would share it and lose submissions. Move the form to a live page (without revalidate) or wrap it in <Personal>.`,
      );
    }
    let js = built.inlineBytes ?? 0;
    for (const u of built.urls ?? []) if (u.endsWith(".js")) js += files.get(toLocalKey(u))!.size;
    if (site.maxClientBytes !== undefined && js > site.maxClientBytes)
      throw new Error(`${page.path} needs ${js} initial JS bytes, exceeding maxClientBytes (${site.maxClientBytes})`);
    paths.set(output, js);
    (output.includes("[") ? patterns : files).set(output, built.blob);
  });
  pageStyles?.pruneInlined();

  if (!files.has("/index.html")) throw new Error("The site needs a home page at /");
  if (routesDir) {
    const { writeRouteTypes } = await import("./typegen");
    const typePaths = [
      ...(fileRoutes?.manifest.routes
        .filter((r) => r.kind !== "error")
        .map((r) => ({ path: r.id, kind: r.kind as "page" | "endpoint" })) ?? []),
      ...site.pages.map((p) => p.path),
    ];
    await writeRouteTypes(root, typePaths, { basePath: config.basePath, trailingSlash: config.trailingSlash });
  }

  if (site.markdown !== false) {
    const { htmlToMarkdown, stripAgentOnlyHtml } = await import("./markdown");
    const mdFrontmatter = typeof site.markdown === "object" && !!site.markdown.frontmatter;
    const llmsPages: import("./llms").LlmsPageEntry[] = [];
    for (const { page, output } of validatedPages) {
      if (errorOutputs.has(output) || output.includes("[")) continue;
      const htmlBlob = files.get(output);
      if (!htmlBlob) continue;
      const rawHtml = await htmlBlob.text(),
        resolved = resolvePageMeta(site, page, config);
      if (page.markdown !== false && !isNoindex(resolved, false, false) && !page.render) {
        const twinPath = toMarkdownPath(page.path);
        const canonical = site.origin ? buildCanonicalUrl(page.path, site.origin, config) : config.basePath + page.path;
        const mdText =
          typeof page.markdown === "string"
            ? withNewline(page.markdown)
            : typeof page.markdown === "function"
              ? withNewline(await page.markdown({ path: page.path, html: rawHtml, params: {} }))
              : htmlToMarkdown(rawHtml, {
                  origin: site.origin,
                  pagePath: config.basePath + page.path,
                  title: resolved.title,
                  description: resolved.description,
                  canonicalUrl: canonical,
                  frontmatter: mdFrontmatter,
                });
        if (!files.has(twinPath)) files.set(twinPath, textBlob(mdText, "text/markdown; charset=utf-8"));
        if (
          site.llms !== false &&
          page.llms !== false &&
          !preview &&
          (!mwProtects || !mwMatches || !mwMatches(page.path))
        ) {
          const pLlms = typeof page.llms === "object" ? page.llms : undefined;
          llmsPages.push({
            path: page.path,
            title: resolved.title || page.path,
            description: mwProtects ? undefined : (pLlms?.description ?? resolved.description),
            section: pLlms?.section,
            markdown: mdText,
            canonicalUrl: canonical,
          });
        }
      }
      if (rawHtml.includes("data-ai-only"))
        files.set(output, textBlob(stripAgentOnlyHtml(rawHtml), "text/html;charset=utf-8"));
    }
    if (site.llms !== false && llmsPages.length > 0 && !preview) {
      const { generateLlmsFullTxt, generateLlmsTxt } = await import("./llms");
      const llmsCfg = typeof site.llms === "object" ? site.llms : undefined;
      const includeFull = mwProtects ? llmsCfg?.full === true : llmsCfg?.full !== false;
      const siteMeta = resolveMetadata({ layers: [site.meta] });
      if (!files.has("/llms.txt")) {
        files.set(
          "/llms.txt",
          textBlob(
            generateLlmsTxt({
              title: llmsCfg?.title ?? (siteMeta.title || "Site"),
              description: mwProtects ? llmsCfg?.description : (llmsCfg?.description ?? siteMeta.description),
              origin: site.origin,
              basePath: config.basePath,
              pages: llmsPages,
              config: { ...llmsCfg, full: includeFull },
            }),
            "text/plain; charset=utf-8",
          ),
        );
      }
      if (includeFull && !files.has("/llms-full.txt")) {
        const fullTxt = generateLlmsFullTxt(llmsPages);
        const maxFull = llmsCfg?.maxFullBytes ?? 1_048_576;
        const fullBytes = Buffer.byteLength(fullTxt);
        if (maxFull > 0 && fullBytes > maxFull) {
          const mb = (fullBytes / 1_048_576).toFixed(2);
          console.warn(
            `[bloodjet] /llms-full.txt is ${mb} MiB (${fullBytes} B > ${maxFull} B). ` +
              `Set llms: { full: false } or exclude large sections with page.llms: false.`,
          );
        }
        files.set("/llms-full.txt", textBlob(fullTxt, "text/plain; charset=utf-8"));
      }
    }
  }
  if (site.manifest && !files.has("/manifest.webmanifest"))
    files.set(
      "/manifest.webmanifest",
      textBlob(serializeManifest(site.manifest, config), "application/manifest+json;charset=utf-8"),
    );

  let originUrl: URL | undefined;
  if (site.origin) {
    originUrl = URL.parse(site.origin) ?? undefined;
    if (!originUrl || !/^https?:$/.test(originUrl.protocol) || originUrl.origin + "/" !== originUrl.href)
      throw new Error("Expected an HTTP(S) origin");
  }
  if (originUrl) {
    const origin = originUrl.origin;
    let hasSitemap = files.has("/sitemap.xml");
    if (!hasSitemap && site.sitemap !== false) {
      const entries: SitemapEntry[] = [];
      for (const { page, output: out } of validatedPages) {
        if (errorOutputs.has(out) || page.sitemap === false) continue;
        const resolved = resolvePageMeta(site, page, config);
        if (isNoindex(resolved, false, false)) continue;
        const imgs: string[] = [...(page.sitemap?.images ?? [])];
        const built = files.get(out);
        if (built)
          for (const m of (await built.text()).matchAll(/<meta\s+property="og:image"\s+content="([^"]+)"/g))
            if (/^https?:\/\//i.test(m[1])) imgs.push(m[1]);
        const languages = resolved.alternates?.languages;
        if (page.path.includes("[")) {
          if (page.sitemap?.params) {
            for (const row of await page.sitemap.params()) {
              entries.push({
                path: expandRoutePattern(page.path, row),
                lastmod: row.lastmod ?? page.sitemap.lastmod,
                images: row.images ? [...imgs, ...row.images] : imgs.length ? imgs : undefined,
                languages,
              });
            }
          }
          continue;
        }
        entries.push({
          path: page.path,
          lastmod: page.sitemap?.lastmod,
          images: imgs.length ? imgs : undefined,
          languages,
        });
      }
      if (site.sitemap && site.sitemap.extra)
        entries.push(...(typeof site.sitemap.extra === "function" ? await site.sitemap.extra() : site.sitemap.extra));
      for (const [p, xml] of generateSitemaps(entries, origin, config, site.sitemap || undefined))
        if (!files.has(p)) files.set(p, textBlob(xml, "application/xml;charset=utf-8"));
      hasSitemap = true;
    }
    if (!files.has("/robots.txt"))
      files.set(
        "/robots.txt",
        textBlob(generateRobotsTxt({ origin, config, robots: site.robots, preview, hasSitemap })),
      );
    if (site.feeds?.rss || site.feeds?.atom || site.feeds?.json) {
      const { renderRssFeed, renderAtomFeed, renderJsonFeed } = await import("./feeds");
      const asList = <T,>(v?: T | readonly T[]) => (!v ? [] : Array.isArray(v) ? v : [v]);
      const matchPrefix = (pagePath: string, prefix: string) => {
        const norm = prefix === "/" ? "/" : prefix.replace(/\/+$/, "");
        return norm === "/" || pagePath === norm || pagePath.startsWith(norm + "/");
      };
      const autoFeedItems = (prefix?: string, category?: string) => {
        const wantCat = category?.toLowerCase();
        const out: import("./feeds").FeedItem[] = [];
        for (const page of site.pages) {
          if (!page.feed || errorOutputs.has(filename(page.path)) || page.path.includes("[")) continue;
          if (prefix && !matchPrefix(page.path, prefix)) continue;
          if (wantCat && !(page.feed.categories ?? []).some((c) => c.toLowerCase() === wantCat)) continue;
          if (isNoindex(resolvePageMeta(site, page, config), false, false)) continue;
          out.push({ ...page.feed, url: config.basePath + page.path });
        }
        return out.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      };
      const seenFeedPaths = new Set<string>();
      for (const [list, defPath, mime, renderFeed] of [
        [asList(site.feeds.rss), "/rss.xml", "application/rss+xml;charset=utf-8", renderRssFeed],
        [asList(site.feeds.atom), "/atom.xml", "application/atom+xml;charset=utf-8", renderAtomFeed],
        [asList(site.feeds.json), "/feed.json", "application/feed+json;charset=utf-8", renderJsonFeed],
      ] as const) {
        for (const feed of list) {
          const fp = feed.path ?? defPath;
          if (seenFeedPaths.has(fp)) throw new Error(`Duplicate feed path: "${fp}"`);
          seenFeedPaths.add(fp);
          if (files.has(fp)) continue;
          const items =
            feed.items === undefined
              ? autoFeedItems(feed.prefix, feed.category)
              : typeof feed.items === "function"
                ? await feed.items()
                : feed.items;
          files.set(fp, textBlob(renderFeed({ ...feed, items }, origin, config.basePath + fp), mime));
        }
      }
    }
  } else if ((preview || site.robots) && !files.has("/robots.txt")) {
    files.set("/robots.txt", textBlob(generateRobotsTxt({ config, robots: site.robots, preview, hasSitemap: false })));
  }
  // Auto-discover all imported islands for live pages so live routes do not need to repeat islands in static body.
  const autoClients = [...registeredClients.values()].filter((c) =>
    c.path.replaceAll("\\", "/").startsWith(normRoot + "/"),
  );
  if (site.pages.some((p) => p.render) && autoClients.length > 0) {
    await resolveClientExports(root, autoClients);
    const islandEntries: string[] = [];
    const islandCode: Record<string, string> = {};
    const keyByEntry = new Map<string, string>();
    for (const { path, mode, exportName, suffix, wantsProps } of autoClients) {
      const relPath = path.replaceAll("\\", "/").slice(normRoot.length);
      const key = hash(mode + ":" + relPath + (suffix ?? ""));
      const entryFile = resolve(root, `.bloodjet-island-${key}.js`);
      islandEntries.push(entryFile);
      keyByEntry.set(entryFile, key);
      Object.assign(islandCode, bootstrap(entryFile, [{ path, mode, exportName, wantsProps }], true, [key]));
    }
    const cacheKey = "islands:" + JSON.stringify([...keyByEntry.values()].sort());
    const cachedIslands = reusable ? before.bundles.get(cacheKey) : undefined;
    const staleIslandTw = Boolean(cachedIslands && cachedIslands.tailwind && updates.length > 0);
    const islandsUnchanged = cachedIslands && !staleIslandTw && !updates.some((u) => cachedIslands.inputs.has(u));
    if (islandsUnchanged && cachedIslands) {
      for (const [url, file] of cachedIslands.files) files.set(url, file);
      manifest.islands = JSON.parse(cachedIslands.urls[0]);
      next?.bundles.set(cacheKey, cachedIslands);
    } else {
      const islandTw: TailwindTracker = { value: false, deps: new Set() };
      const islandCssAssets: import("./styles").CssAssetTracker = { files: new Map(), inputs: new Set() };
      const { outputs, metafile } = await Bun.build({
        metafile: true,
        entrypoints: islandEntries,
        files: { ...assets, ...islandCode },
        target: "browser",
        env: "disable",
        define: bundleOptions.define,
        plugins: [
          createCssPlugin(islandTw, islandCssAssets, config.publicAssetPrefix, config.localAssetPrefix),
          serverOnlyPlugin(root),
          reactCompatPlugin(root || process.cwd(), "browser"),
        ],
        jsx: { development: false, importSource: "preact" },
        minify: true,
        sourcemap: "none",
        splitting: true,
        publicPath: config.publicAssetPrefix,
        naming: { entry: "[hash].[ext]", asset: "[hash].[ext]", chunk: "[hash].[ext]" },
      });
      if (metafile) {
        const islandFiles: Files = new Map();
        const islandMap: Record<string, string[]> = {};
        for (const output of outputs) {
          const localUrl = config.localAssetPrefix + output.path.slice(2);
          islandFiles.set(localUrl, output);
          files.set(localUrl, output);
        }
        for (const [outPath, meta] of Object.entries(metafile.outputs)) {
          if (!meta.entryPoint) continue;
          const key = keyByEntry.get(resolve(meta.entryPoint));
          if (!key) continue;
          const eager = new Set([outPath]);
          for (const current of eager) {
            for (const dep of metafile.outputs[current]?.imports ?? []) {
              if (dep.kind === "import-statement" && metafile.outputs[dep.path]) eager.add(dep.path);
            }
          }
          const urls = [...eager].map((p) => config.publicAssetPrefix + p.slice(2));
          if (meta.cssBundle) urls.unshift(config.publicAssetPrefix + meta.cssBundle.slice(2));
          islandMap[key] = urls;
        }
        for (const [assetPath, blob] of islandCssAssets.files) {
          islandFiles.set(assetPath, blob);
          files.set(assetPath, blob);
        }
        const islandInputs = new Set(Object.keys(metafile.inputs).map((name) => resolve(name).replaceAll("\\", "/")));
        for (const inputPath of islandCssAssets.inputs) islandInputs.add(inputPath.replaceAll("\\", "/"));
        for (const dep of islandTw.deps) islandInputs.add(dep.replaceAll("\\", "/"));
        manifest.islands = islandMap;
        next?.bundles.set(cacheKey, {
          urls: [JSON.stringify(islandMap)],
          files: islandFiles,
          inputs: islandInputs,
          tailwind: islandTw.value,
        });
      }
    }
  }
  if (site.middleware) manifest.middleware = true;
  if (Object.keys(manifest.routes).length || manifest.middleware)
    files.set(manifestPath, textBlob(JSON.stringify(manifest)));
  if (next)
    for (const image of next.images.values()) for (const [name, f] of image.files) files.set(toLocalKey(name), f);
  const outputModes = fileRoutes
    ? new Map(
        validatedPages.map(({ page, output }) => [
          output,
          fileRoutes.modeReasons.get(page.path) ?? (page.render ? "live" : "static"),
        ]),
      )
    : undefined;
  if (report || (!cache && site.maxTransferBytes !== undefined))
    await reportBuild(
      root,
      new Map([...files, ...patterns]),
      paths,
      site,
      build.publicPaths,
      fast ? 9 : 11,
      outputModes,
    );
  if (!cache) await images.prune();
  const guard = secretGuard();
  if (guard) {
    const textRe = /\.(?:m?[jt]s|cjs|css|map|json|html|md|txt|xml|webmanifest)$/i;
    for (const [filePath, blob] of files) {
      if (!textRe.test(filePath)) continue;
      const leaked = guard.find(await blob.text());
      if (leaked)
        throw new Error(
          `Build blocked: "${filePath}" contains server secret "${leaked}". Remove it from client or static output.`,
        );
    }
  }
  if (!cache) {
    await images.prune();
    await og?.prune();
  }
  if (cache && next) Object.assign(cache, next);
  return files;
}

const STATIC_HOSTS = [
  ["BLOODJET_STATIC_HOST", "1"],
  ["VERCEL", "1"],
  ["CF_PAGES", "1"],
  ["NETLIFY", "true"],
] as const;

async function preservePrevAssets(root: string, prevDist: string, nextFiles: Files, prefix: string) {
  try {
    const sub = prefix.replace(/^\/+|\/+$/g, "");
    const prevDir = sub ? resolve(prevDist, sub) : "";
    if (
      !prevDir ||
      !(await stat(prevDir).then(
        (x) => x.isDirectory(),
        () => false,
      ))
    )
      return;
    const store = resolve(root, Bun.env.PREVIOUS_ASSETS_DIR || ".bloodjet-cache/prev-assets");
    const writes: Promise<unknown>[] = [];
    for (const n of new Bun.Glob("**/*").scanSync({ cwd: prevDir })) {
      const r = n.replaceAll("\\", "/");
      if (!nextFiles.has(prefix + r)) writes.push(Bun.write(resolve(store, r), Bun.file(resolve(prevDir, n))));
    }
    await Promise.all(writes);
    const ttlMs = Math.max(0, Number(Bun.env.PREV_ASSETS_TTL_HOURS ?? 24)) * 3600_000;
    const cutoff = Date.now() - ttlMs;
    const kept: [string, number][] = [];
    for (const n of new Bun.Glob("**/*").scanSync({ cwd: store })) {
      const f = resolve(store, n);
      const st = await stat(f).catch(() => null);
      if (!st || nextFiles.has(prefix + n.replaceAll("\\", "/")) || (ttlMs > 0 && st.mtimeMs < cutoff)) {
        await rm(f, { force: true });
      } else kept.push([f, st.mtimeMs]);
    }
    if (kept.length > 500) {
      kept.sort((a, b) => a[1] - b[1]);
      await Promise.all(kept.slice(0, kept.length - 500).map(([f]) => rm(f, { force: true })));
    }
  } catch {}
}

export async function publish(
  root: string,
  options?: {
    fast?: boolean;
    json?: boolean;
    target?: string;
    outfile?: string;
    cross?: string;
    allowStaticFallback?: boolean;
  },
) {
  const start = performance.now();
  let files: Files;
  let site: Awaited<ReturnType<typeof loadSite>>["site"];
  let config: Awaited<ReturnType<typeof loadSite>>["config"];
  let protectedStatic: string[];
  let personalStatic: string[] = [];
  {
    using graph = new Bun.ModuleGraph();
    const { compile: runCompile } = await graph.import<typeof import("./build")>(import.meta.dir + "/build.tsx");
    const { loadSite: runLoadSite } = await graph.import<typeof import("./render")>(import.meta.dir + "/render.tsx");
    const loaded = await graph.run(runLoadSite, root);
    ({ site, config } = loaded);
    protectedStatic =
      loaded.mwMatches && !isPublicMiddleware(site.middleware)
        ? site.pages.filter((p) => !p.render && !errorPages.has(p.path) && loaded.mwMatches!(p.path)).map((p) => p.path)
        : [];
    const hit = !options?.target ? STATIC_HOSTS.find(([k, v]) => Bun.env[k] === v) : undefined;
    if (protectedStatic.length && hit) {
      throw new Error(
        `Site.middleware covers static page(s) (${protectedStatic.join(", ")}), which static hosting (${hit[0]}=${hit[1]}) cannot protect. Serve with "bloodjet start", add render() to those pages, or scope Site.middleware with { match, handle }.`,
      );
    }
    files = await graph.run(runCompile, root, { report: !options?.json, fast: options?.fast });
    const manifestBlob = files.get(manifestPath);
    if (manifestBlob && manifestBlob.size > 0) {
      const builtManifest = JSON.parse(await manifestBlob.text()) as Manifest;
      personalStatic = loaded.site.pages
        .filter((p) => !p.render && !errorPages.has(p.path) && builtManifest.routes[filename(p.path)]?.personal)
        .map((p) => p.path);
      if (personalStatic.length && hit) {
        throw new Error(
          `Static page(s) (${personalStatic.join(", ")}) use <Personal>, ` +
            `which static hosting (${hit[0]}=${hit[1]}) cannot render per visitor. ` +
            `Serve with "bloodjet start", or add render() to those pages.`,
        );
      }
    }
  }
  const dist = resolve(root, config.distDir);
  const temp = root + "/.bloodjet-" + Bun.randomUUIDv7();
  const replace = await Bun.file(dist + manifestPath).exists();
  if (
    !replace &&
    (await stat(dist).then(
      () => true,
      () => false,
    ))
  ) {
    throw new Error("Refusing to overwrite a non-Bloodjet dist directory");
  }
  try {
    await Promise.all([...files].map(([name, data]) => Bun.write(temp + name, data)));
    if (!files.has(manifestPath)) await Bun.write(temp + manifestPath, "");
    await mkdir(dirname(dist), { recursive: true });
    if (replace) {
      let moved = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await rename(dist, temp + "-previous");
          moved = true;
          break;
        } catch (err) {
          const code = (err as Bun.SystemError)?.code;
          if (code === "EXDEV") break;
          if ((code === "EPERM" || code === "EBUSY") && process.platform === "win32" && attempt < 4) {
            await Bun.sleep(25 * (attempt + 1));
            continue;
          }
          if ((code === "EPERM" || code === "EBUSY") && process.platform === "win32") break;
          throw err;
        }
      }
      if (!moved) {
        await cp(dist, temp + "-previous", { recursive: true, force: true });
        if (process.platform !== "win32") await rm(dist, { recursive: true, force: true }).catch(() => {});
      }
    }
    try {
      await rename(temp, dist);
    } catch (error) {
      const code = (error as Bun.SystemError)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "ENOTEMPTY") && process.platform === "win32") {
        await Promise.all(
          [...files].map(([name, data]) =>
            Bun.write(dist + name, data).catch(async (e) => {
              if (name.startsWith(config.localAssetPrefix) && (await Bun.file(dist + name).exists())) return;
              throw e;
            }),
          ),
        );
        if (!files.has(manifestPath)) await Bun.write(dist + manifestPath, "");
      } else {
        if (replace) await rename(temp + "-previous", dist);
        throw error;
      }
    }
    if (replace) {
      await preservePrevAssets(root, temp + "-previous", files, config.localAssetPrefix);
      await rm(temp + "-previous", { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
  const deploy = options?.target
    ? await (await import("./deploy")).runDeployTarget({
        ...options,
        target: options.target,
        root,
        distDir: dist,
        site,
        config,
        quiet: !!options.json,
      })
    : undefined;
  const pages = [...files.keys()].filter((p) => p.endsWith(".html")).length;
  const assets = files.size - pages - Number(files.has(manifestPath));
  const durationMs = Math.round(performance.now() - start);
  if (options?.json) {
    console.log(
      JSON.stringify({
        ok: true,
        root,
        distDir: dist,
        pages,
        assets,
        durationMs,
        ...(protectedStatic.length ? { protectedStatic } : {}),
        ...(personalStatic.length ? { personalStatic } : {}),
        ...(deploy ? { deploy } : {}),
      }),
    );
  } else {
    console.log(`Bloodjet built ${pages} pages and ${assets} assets in ${durationMs} ms`);
    if (protectedStatic.length) {
      console.log(
        `Note: Site.middleware protects static page(s) in dist/ (${protectedStatic.join(", ")}); ` +
          `serve with "bloodjet start", not a static host.`,
      );
    }
    if (personalStatic.length) {
      console.log(
        `Note: Static page(s) in dist/ (${personalStatic.join(", ")}) use <Personal>; ` +
          `serve with "bloodjet start", not a static host.`,
      );
    }
  }
}
