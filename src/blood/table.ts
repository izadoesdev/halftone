import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { version as bloodjetVersion } from "../../package.json";
import { errorOutputs, isStaticProtected, type Manifest, manifestPath, mapPool } from "../core/constants";
import { prepare } from "../http/delivery";
import { scanEndpoints } from "../routing/endpoints";
import { outputToPath } from "../routing/route-match";
import { createAppHandler, hasObs, loadStartConfig } from "../server/serve";
import { isAuthoredStatus } from "../server/status";
import { bloodSourceHash } from "./compiler";

const TABLE_MAGIC = "BJTB0001";
const TABLE_SCHEMA = "BJTB0001-v3";
export const TABLE_FOOTER_LEN = 32;
const FLAG_HAS_NAV = 1;
const FLAG_AUTHORED_404 = 2;
const FLAG_NORMALIZE_DOTS = 4;
const ENTRY_HAS_MD = 1;
const ENTRY_APPEND_QUERY = 2;
const ENTRY_POST_REDIRECT = 4;
const PRIVATE_OR_NO_STORE = /\b(?:private|no-store)\b/i;
const enc = new TextEncoder();

type TableVariant = { encoding: 0 | 1 | 2; tag: string; headers: string; validators: string; body: Uint8Array };
type TableEntry = {
  path: string;
  status: number;
  flags: number;
  modified: string;
  location: string;
  variants: TableVariant[];
};
export type BloodTableInfo = {
  tablePath: string;
  hybrid: boolean;
  complete: boolean;
  bunReasons: string[];
  routeCount: number;
};

type SiteRuntime = Awaited<ReturnType<typeof loadStartConfig>>;
type Rules = SiteRuntime["rules"];
type FetchFn = (req: Request) => Response | Promise<Response>;

// One classifier per rule kind: returns null when exact/safe for Blood, or the reason Bun must answer.
function classifyRedirect(r: Rules["redirects"][number]): string | null {
  if (r.when) return "redirect needs Bun: when condition";
  if (!r.exact || r.pattern.params.length > 0) return "redirect needs Bun: pattern rule";
  if (r.to.includes("?")) return `redirect -> ${r.to} needs Bun: query merging`;
  return null;
}

function classifyRewrite(r: Rules["rewrites"][number]): string | null {
  if (r.when) return "rewrite needs Bun: when condition";
  if (r.external) return `rewrite -> ${r.to} needs Bun: external proxy`;
  if (!r.exact || r.pattern.params.length > 0) return "rewrite needs Bun: pattern rule";
  if (r.to.includes("?")) return `rewrite -> ${r.to} needs Bun: query rewrite`;
  return null;
}

function classifyHeader(h: Rules["headers"][number]): string | null {
  return h.when ? "header rule needs Bun: when condition" : null;
}

function makeWriter() {
  const chunks: Uint8Array[] = [];
  const push = (b: Uint8Array) => {
    if (b.byteLength) chunks.push(b);
  };
  const num = (size: number, write: (dv: DataView) => void) => {
    const b = new Uint8Array(size);
    write(new DataView(b.buffer));
    chunks.push(b);
  };
  const u8 = (v: number) => chunks.push(new Uint8Array([v & 0xff]));
  const u16 = (v: number) => num(2, (d) => d.setUint16(0, v, true));
  const u32 = (v: number) => num(4, (d) => d.setUint32(0, v >>> 0, true));
  const u64 = (v: number) => num(8, (d) => d.setBigUint64(0, BigInt(v), true));
  const str = (s: string) => {
    const b = enc.encode(s);
    u32(b.byteLength);
    push(b);
  };
  const variants = (list: TableVariant[]) => {
    u8(list.length);
    for (const v of list) {
      u8(v.encoding);
      str(v.tag);
      str(v.headers);
      str(v.validators);
      u64(v.body.byteLength);
      push(v.body);
    }
  };
  return { push, u8, u16, u32, u64, str, variants, finish: () => new Uint8Array(Buffer.concat(chunks)) };
}

export function buildTrailer(payloadOff: number, payloadLen: number, checksum: number): Uint8Array {
  const w = makeWriter();
  w.push(enc.encode(TABLE_MAGIC));
  w.u64(payloadOff);
  w.u64(payloadLen);
  w.u32(checksum);
  w.u32(0);
  return w.finish();
}

function formatHeaders(headers: Headers, skip?: string): string {
  let out = "";
  for (const [k, v] of headers) {
    if (k === "content-length" || k === "date" || k === skip) continue;
    out += `${k}: ${v}\r\n`;
  }
  return out;
}

const hasSetCookie = (headers: Headers) => headers.has("set-cookie") || headers.getSetCookie().length > 0;
const isUnshareable = (headers: Headers) =>
  hasSetCookie(headers) || PRIVATE_OR_NO_STORE.test(headers.get("cache-control") ?? "");

async function captureVariants(
  fetchFn: FetchFn,
  urlPath: string,
  baseHeaders: Record<string, string>,
  wantCompressed: boolean,
  allowPrivateOrNoStore = false,
) {
  const variants: TableVariant[] = [];
  let status = 0,
    modified = "",
    vary = "",
    contentType = "",
    location = "",
    redirectHeaders = "",
    unshareable = false;

  for (const [encName, encCode] of [
    ["identity", 0],
    ["br", 1],
    ["gzip", 2],
  ] as const) {
    if (encCode > 0 && (!wantCompressed || !vary.toLowerCase().includes("accept-encoding"))) break;
    const res = await fetchFn(
      new Request(`http://localhost${urlPath}`, { headers: { ...baseHeaders, "Accept-Encoding": encName } }),
    );
    if (encCode === 0) {
      status = res.status;
      modified = res.headers.get("last-modified") ?? "";
      vary = res.headers.get("vary") ?? "";
      contentType = res.headers.get("content-type") ?? "";
      if (status >= 300 && status < 400) {
        unshareable = hasSetCookie(res.headers);
        location = res.headers.get("location") ?? "";
        redirectHeaders = formatHeaders(res.headers, "location");
        break;
      }
      if (status === 200 && !allowPrivateOrNoStore && isUnshareable(res.headers)) {
        unshareable = true;
        break;
      }
    } else if ((res.headers.get("content-encoding") ?? "identity") !== encName) continue;

    const tag = res.headers.get("etag") ?? "";
    const body = await res.bytes();
    const validators =
      status === 200 && tag
        ? formatHeaders(
            (
              await fetchFn(
                new Request(`http://localhost${urlPath}`, {
                  headers: { ...baseHeaders, "Accept-Encoding": encName, "If-None-Match": tag },
                }),
              )
            ).headers,
          )
        : "";
    variants.push({ encoding: encCode, tag, headers: formatHeaders(res.headers), validators, body });
  }
  return { status, modified, vary, contentType, location, redirectHeaders, variants, unshareable };
}

const externalPathFor = (internalPath: string, basePath: string, trailingSlash: boolean) =>
  !basePath
    ? internalPath
    : internalPath === "/"
      ? trailingSlash
        ? `${basePath}/`
        : basePath
      : `${basePath}${internalPath}`;

const toggleSlash = (p: string) => (p.endsWith("/") ? p.slice(0, -1) : `${p}/`);

function findRouteEndpointFiles(root: string, routesDir?: string): string[] {
  if (!routesDir) return [];
  const out: string[] = [];
  for (const raw of new Bun.Glob("**/route.{ts,tsx,js,jsx}").scanSync({ cwd: routesDir })) {
    if (!raw.split(/[\\/]/).some((s) => s[0] === "." || s[0] === "_"))
      out.push(relative(root, resolve(routesDir, raw)).replaceAll("\\", "/"));
  }
  return out.sort();
}

const loadedRoots = new Set<string>();

async function analyzeSite(root: string) {
  // First load in a fresh process imports directly; repeat in-process loads use a fresh ModuleGraph to bypass cache.
  let rt: SiteRuntime;
  if (!loadedRoots.has(root)) {
    loadedRoots.add(root);
    rt = await loadStartConfig(root);
  } else {
    using graph = new Bun.ModuleGraph();
    const { loadStartConfig: freshLoad } = await graph.import<typeof import("../server/serve")>(
      resolve(import.meta.dir, "../server/serve.ts"),
    );
    rt = await graph.run(freshLoad, root);
  }
  const { config, rules } = rt;
  const distDir = resolve(root, config.distDir);
  if (!(await Bun.file(`${distDir}/index.html`).exists())) throw new Error("Build the site first");

  const bunReasons: string[] = [];
  const liveOutputs = new Set<string>();
  const manifestFile = Bun.file(distDir + manifestPath);
  let manifestMiddleware = false;
  if ((await manifestFile.exists()) && manifestFile.size > 0) {
    try {
      const parsed = (await manifestFile.json()) as Manifest;
      manifestMiddleware = Boolean(parsed.middleware);
      for (const [outKey, route] of Object.entries(parsed.routes ?? {})) {
        liveOutputs.add(outKey);
        bunReasons.push(
          `${outputToPath(outKey, config.trailingSlash)} needs Bun: ${route.personal ? "<Personal>" : "live render()"}`,
        );
      }
    } catch {
      bunReasons.push("dist/.bloodjet needs Bun: unreadable manifest");
    }
  }
  for (const ep of scanEndpoints(root, rt.srcDir))
    bunReasons.push(
      `${ep.routePath} needs Bun: endpoint (${relative(root, resolve(ep.dir, ep.name)).replaceAll("\\", "/")})`,
    );
  for (const rel of findRouteEndpointFiles(root, rt.routesDir)) bunReasons.push(`${rel} needs Bun: route endpoint`);
  if (rt.realtime) bunReasons.push(`${config.basePath + rt.realtime.path} needs Bun: Site.realtime`);
  const skipAllStatic = Boolean(rt.observability || hasObs(root));
  if (skipAllStatic) bunReasons.push("all routes need Bun: observability");
  if (rt.navigation) bunReasons.push("soft-navigation requests need Bun: Site.navigation");
  if (rt.images && !rt.images.loader) bunReasons.push(`${config.basePath}/_bloodjet/image needs Bun: Site.images`);
  if (rt.detector) bunReasons.push("markdown UA detection needs Bun: Site.markdown.userAgentDetection");
  try {
    if (readdirSync(resolve(root, Bun.env.PREVIOUS_ASSETS_DIR || ".bloodjet-cache/prev-assets")).length > 0)
      bunReasons.push("previous hashed assets need Bun");
  } catch {}

  const allDistRels: string[] = [];
  const diskEntries: { key: string; diskRel: string; internalPath: string; page: boolean }[] = [];
  let diskCount = 0;
  for (const raw of new Bun.Glob("**/*").scanSync({ cwd: distDir, dot: true })) {
    const diskRel = raw.replaceAll("\\", "/");
    allDistRels.push(diskRel);
    const key = "/" + (/[^\x00-\x7f]/.test(diskRel) ? diskRel.normalize("NFC") : diskRel);
    if (key === manifestPath || errorOutputs.has(key)) continue;
    // Match serve.ts: ignore hidden files except /.well-known/
    if (diskRel[0] === "." && !diskRel.startsWith(".well-known/")) continue;
    diskCount++;
    const page = key.endsWith("/index.html");
    const internalPath = page ? outputToPath(key, config.trailingSlash) : key;
    diskEntries.push({ key, diskRel, internalPath, page });
  }
  allDistRels.sort();

  const hasMiddleware = Boolean(rt.middleware || manifestMiddleware);
  if (hasMiddleware) {
    let n = 0;
    for (const e of diskEntries) {
      if (rt.mwMatches && isStaticProtected(e.internalPath, config.localAssetPrefix) && rt.mwMatches(e.internalPath))
        if (n++ < 5) bunReasons.push(`${e.internalPath} needs Bun: middleware`);
    }
    if (n === 0) bunReasons.push("Site.middleware needs Bun for protected paths");
  }

  for (const r of rules.redirects) {
    const why = classifyRedirect(r);
    if (why) bunReasons.push(why);
  }
  for (const r of rules.rewrites) {
    const why = classifyRewrite(r);
    if (why) bunReasons.push(why);
  }
  for (const h of rules.headers) {
    const why = classifyHeader(h);
    if (why) bunReasons.push(why);
    else if (h.pattern.params.length > 0 && h.pattern.regex.source !== "^\\/(.*)$")
      bunReasons.push("header rule needs Bun for unmatched paths");
  }
  if (config.basePath && rules.headers.length > 0)
    bunReasons.push("basePath + Site.headers needs Bun for outside-basePath 404 headers");

  return { rt, distDir, allDistRels, diskEntries, diskCount, liveOutputs, hasMiddleware, skipAllStatic, bunReasons };
}

type SiteAnalysis = Awaited<ReturnType<typeof analyzeSite>>;

function isShadowedByDynamicRule(p: string, rules: Rules): boolean {
  const alt = p === "/" ? null : toggleSlash(p);
  return (
    rules.redirects.some(
      (r) =>
        classifyRedirect(r) !== null &&
        (r.pattern.regex.test(p) || (Boolean(alt) && r.exact && r.pattern.regex.test(alt!))),
    ) ||
    rules.rewrites.some((r) => classifyRewrite(r) !== null && r.pattern.regex.test(p)) ||
    rules.headers.some((h) => classifyHeader(h) !== null && h.pattern.regex.test(p))
  );
}

function strictJson(value: unknown): string | null {
  try {
    return JSON.stringify(value, (_k, v: unknown) => {
      if (v instanceof RegExp) return v.toString();
      if (typeof v === "function" || typeof v === "symbol") throw new Error("non-serializable");
      return v;
    });
  } catch {
    return null;
  }
}

/**
 * Compute an honest reuse key solely from what the loaded site resolves to
 * (rules, full allowed candidate set, config, Bloodjet version, native source hash,
 * and dist/http cache stats). Returns null to force rebuild if unrepresentable.
 */
function computeHonestTableKey(
  root: string,
  distDir: string,
  srcHash: string,
  info: SiteAnalysis,
  sortedCandidates: readonly string[],
): string | null {
  if (Bun.env.BLOODJET_NO_TABLE_CACHE === "1") return null;
  const { rt, bunReasons, skipAllStatic } = info;
  const resolvedJson = strictJson({
    schema: TABLE_SCHEMA,
    bloodjetVersion,
    srcHash,
    config: rt.config,
    preview: rt.preview,
    origin: rt.origin ?? null,
    navigation: rt.navigation,
    realtime: Boolean(rt.realtime),
    images: Boolean(rt.images && !rt.images.loader),
    detector: Boolean(rt.detector),
    observability: skipAllStatic,
    rules: { redirects: rt.rules.redirects, rewrites: rt.rules.rewrites, headers: rt.rules.headers },
    bunReasons,
  });
  if (resolvedJson === null) return null;

  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(resolvedJson);
  hasher.update("\0c:");
  hasher.update(sortedCandidates.join("\n"));
  hasher.update("\0d:");
  const distLines: string[] = [];
  for (const rel of info.allDistRels) {
    const st = lstatSync(`${distDir}/${rel}`, { throwIfNoEntry: false });
    if (st) distLines.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
  }
  hasher.update(distLines.join("\n"));
  // .bloodjet-cache/http is content-addressed by dist/ bytes (already hashed above); stat the directory itself for deletions.
  const httpSt = statSync(`${root}/.bloodjet-cache/http`, { throwIfNoEntry: false });
  hasher.update(httpSt ? `\0h:${Math.trunc(httpSt.mtimeMs)}` : "\0h:0");
  return hasher.digest("hex");
}

function exactSourceOf(re: RegExp): string | null {
  const m = /^\^(\/.*)\$$/.exec(re.source.replaceAll("\\/", "/"));
  return m ? m[1]!.replace(/\\([.*+?^${}()|[\]\\])/g, "$1") : null;
}

function collectSafeCandidates(info: SiteAnalysis, complete: boolean): string[] {
  const { rt, diskEntries, liveOutputs, hasMiddleware, skipAllStatic } = info;
  if (skipAllStatic) return [];
  const { config, rules } = rt;
  const hasDynamicRules =
    rules.redirects.some((r) => classifyRedirect(r) !== null) ||
    rules.rewrites.some((r) => classifyRewrite(r) !== null) ||
    rules.headers.some((h) => classifyHeader(h) !== null);
  const isSafe =
    !hasMiddleware && !hasDynamicRules
      ? () => true
      : (p: string) =>
          (!hasMiddleware ||
            (Boolean(rt.mwMatches) && !(isStaticProtected(p, config.localAssetPrefix) && rt.mwMatches!(p)))) &&
          (!hasDynamicRules || !isShadowedByDynamicRule(p, rules));

  const candidates = new Set<string>();
  const add = (p: string) => {
    if (isSafe(p)) candidates.add(externalPathFor(p, config.basePath, config.trailingSlash));
  };
  for (const e of diskEntries) {
    if (liveOutputs.has(e.key) || !isSafe(e.internalPath)) continue;
    add(e.internalPath);
    if (e.page && e.internalPath !== "/") add(toggleSlash(e.internalPath));
    if (e.internalPath.endsWith(".md") && e.internalPath !== "/index.md")
      add(`${e.internalPath.slice(0, -3)}/index.md`);
  }
  if (config.basePath && isSafe("/")) candidates.add(config.trailingSlash ? config.basePath : `${config.basePath}/`);
  // Only freeze /_bloodjet/health in pure-static/pack mode; in hybrid mode Bun must answer so draining reports 503.
  if (complete && isSafe("/_bloodjet/health")) candidates.add(`${config.basePath}/_bloodjet/health`);

  for (const r of rules.redirects) {
    if (classifyRedirect(r) !== null) continue;
    const src = exactSourceOf(r.pattern.regex);
    if (src) {
      add(src);
      if (src !== "/") add(toggleSlash(src));
    }
  }
  for (const r of rules.rewrites) {
    if (classifyRewrite(r) !== null) continue;
    const src = exactSourceOf(r.pattern.regex);
    const tKey = r.to === "/" ? "/index.html" : r.to.endsWith("/") ? `${r.to}index.html` : `${r.to}/index.html`;
    if (src && !liveOutputs.has(tKey) && isSafe(r.to)) add(src);
  }
  return [...candidates].sort();
}

async function probeCandidate(
  fetchFn: FetchFn,
  extPath: string,
  complete: boolean,
  isHealth: boolean,
): Promise<TableEntry[]> {
  const wire = /[^\x00-\x7f]/.test(extPath) ? encodeURI(extPath) : extPath;
  const cap = await captureVariants(fetchFn, wire, {}, true, isHealth);
  if (cap.unshareable) return [];
  if (cap.status >= 300 && cap.status < 400) {
    if (!cap.location) return [];
    const postRes = await fetchFn(new Request(`http://localhost${wire}`, { method: "POST" }));
    const flags =
      (!cap.location.includes("?") ? ENTRY_APPEND_QUERY : 0) |
      (postRes.status === cap.status ? ENTRY_POST_REDIRECT : 0);
    return [
      {
        path: extPath,
        status: cap.status,
        flags,
        modified: "",
        location: cap.location,
        variants: [{ encoding: 0, tag: "", headers: cap.redirectHeaders, validators: "", body: new Uint8Array(0) }],
      },
    ];
  }
  if (cap.status !== 200) return [];

  let flags = 0;
  const out: TableEntry[] = [];
  if (cap.contentType.includes("text/html") && cap.vary.toLowerCase().includes("accept")) {
    const mdCap = await captureVariants(fetchFn, wire, { Accept: "text/markdown" }, complete);
    if (!mdCap.unshareable && mdCap.status === 200 && mdCap.contentType.includes("text/markdown")) {
      flags |= ENTRY_HAS_MD;
      if (complete)
        out.push({
          path: `\0md:${extPath}`,
          status: 200,
          flags: 0,
          modified: mdCap.modified,
          location: "",
          variants: mdCap.variants,
        });
    }
  }
  out.unshift({ path: extPath, status: 200, flags, modified: cap.modified, location: "", variants: cap.variants });
  return out;
}

async function writeAtomic(target: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${target}.${Bun.randomUUIDv7()}`;
  await Bun.write(tmp, data);
  await rename(tmp, target);
}

export async function buildBloodTable(rootDir: string): Promise<BloodTableInfo> {
  const root = resolve(rootDir);
  const info = await analyzeSite(root);
  const { rt, distDir, diskEntries, diskCount, liveOutputs, skipAllStatic, bunReasons } = info;
  const { config, rules } = rt;
  const complete = bunReasons.length === 0;
  const bloodDir = `${root}/.bloodjet-cache/blood`;
  const tablePath = `${bloodDir}/table.bjtb`;
  const metaPath = `${bloodDir}/table.meta`;

  const sortedCandidates = collectSafeCandidates(info, complete);
  const srcHash = await bloodSourceHash();
  const fingerprint = computeHonestTableKey(root, distDir, srcHash, info, sortedCandidates);

  if (fingerprint !== null && existsSync(tablePath) && existsSync(metaPath)) {
    try {
      const meta = (await Bun.file(metaPath).json()) as {
        fingerprint: string;
        complete: boolean;
        bunReasons: string[];
        routeCount: number;
      };
      if (meta.fingerprint === fingerprint)
        return {
          tablePath,
          hybrid: !meta.complete,
          complete: meta.complete,
          bunReasons: meta.bunReasons,
          routeCount: meta.routeCount,
        };
    } catch {}
  }

  if (!skipAllStatic) {
    const staticFiles = new Map<string, Blob>();
    for (const e of diskEntries)
      if (!liveOutputs.has(e.key)) staticFiles.set(e.key, Bun.file(`${distDir}/${e.diskRel}`));
    const f404 = Bun.file(`${distDir}/404.html`);
    if (complete && (await f404.exists())) staticFiles.set("/404.html", f404);
    await prepare(root, staticFiles);
  }

  const entries: TableEntry[] = [];
  let err404: [TableVariant[], TableVariant[]] = [[], []];
  let err405: [TableVariant[], TableVariant[]] = [[], []];
  let globalHeaders = "";
  let authored404 = false;

  if (!skipAllStatic) {
    const app = await createAppHandler({ root, nativeRoutes: false });
    const healthExtPath = `${config.basePath}/_bloodjet/health`;
    const probed = new Array<TableEntry[]>(sortedCandidates.length);
    await mapPool(sortedCandidates, 32, async (extPath, idx) => {
      probed[idx] = await probeCandidate(app.fetch, extPath, complete, complete && extPath === healthExtPath);
    });
    for (const group of probed) entries.push(...group);

    if (complete) {
      const f404 = Bun.file(`${distDir}/404.html`);
      if (await f404.exists()) authored404 = isAuthoredStatus(await f404.text());
      const missingPath = `${config.basePath}/__bloodjet_missing_probe__`;
      const accepts = ["text/html", "text/plain"] as const;
      err404 = (await Promise.all(
        accepts.map(async (Accept) => (await captureVariants(app.fetch, missingPath, { Accept }, true, true)).variants),
      )) as [TableVariant[], TableVariant[]];
      err405 = (await Promise.all(
        accepts.map(async (Accept) => {
          const r = await app.fetch(
            new Request(`http://localhost${missingPath}`, { method: "DELETE", headers: { Accept } }),
          );
          return [
            { encoding: 0 as const, tag: "", headers: formatHeaders(r.headers), validators: "", body: await r.bytes() },
          ];
        }),
      )) as [TableVariant[], TableVariant[]];
    }
    if (rules.headers.length > 0) {
      const probe406 = await app.fetch(
        new Request(`http://localhost${externalPathFor("/", config.basePath, config.trailingSlash)}`, {
          headers: { "Accept-Encoding": "*;q=0" },
        }),
      );
      globalHeaders = formatHeaders(probe406.headers, "vary");
    }
  }

  const normalizeDots = rules.hasAny || Boolean(config.basePath) || !config.trailingSlash || diskCount > 256;
  const w = makeWriter();
  w.push(enc.encode(TABLE_MAGIC));
  w.u32(
    (rt.navigation ? FLAG_HAS_NAV : 0) |
      (authored404 ? FLAG_AUTHORED_404 : 0) |
      (normalizeDots ? FLAG_NORMALIZE_DOTS : 0),
  );
  w.u32(entries.length);
  w.str(globalHeaders);
  w.variants(err404[0]);
  w.variants(err404[1]);
  w.variants(err405[0]);
  w.variants(err405[1]);
  for (const e of entries) {
    w.str(e.path);
    w.u16(e.status);
    w.u8(e.flags);
    w.str(e.modified);
    w.str(e.location);
    w.variants(e.variants);
  }
  const payload = w.finish();
  const encoded = Buffer.concat([payload, buildTrailer(0, payload.byteLength, crc32(payload))]);

  await mkdir(bloodDir, { recursive: true });
  await writeAtomic(tablePath, encoded);
  const finalFp = computeHonestTableKey(root, distDir, srcHash, info, sortedCandidates);
  if (finalFp !== null)
    await writeAtomic(
      metaPath,
      JSON.stringify({ fingerprint: finalFp, complete, bunReasons, routeCount: entries.length }),
    );
  else await rm(metaPath, { force: true });
  return { tablePath, hybrid: !complete, complete, bunReasons, routeCount: entries.length };
}

export async function prepareBloodIndex(root: string): Promise<string> {
  return (await buildBloodTable(root)).tablePath;
}
