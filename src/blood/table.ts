import { readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { mapPool } from "../core/constants";
import { errorContent, type ErrorLook } from "../core/error-page";
import { fwPath } from "../core/fw-path";
import { replacedAssetsFolder } from "../core/data-folder";
import { replaceFile } from "../core/local-file";
import { OTHER_FORM_CACHING } from "../core/page-mark";
import { join, resolve } from "../core/paths";
import { runRequestScope } from "../core/request-scope";
import { prepare } from "../http/delivery";
import { cspSha256 } from "../render/head";
import { outputToPath } from "../routing/route-match";
import { finish } from "../server/finish";
import { methodNotAllowed } from "../server/request-guard";
import { healthRes } from "../server/pipeline";
import { createAppHandler, hasObs, openBuiltSite } from "../server/serve";
import { hasShutdownHook } from "../server/shutdown";
import { isAuthoredStatus } from "../server/status";
import type { CompiledCsp } from "../site/load";

const TABLE_MAGIC = "BJTB0002";
export const TABLE_FOOTER_LEN = 32;
const FLAG_AUTHORED_404 = 1;
const ENTRY_HAS_MD = 1;
const ENTRY_REDIRECTS_POST = 2;
const ENTRY_REDIRECTS_ALL = 4;
/** What Blood says no with when no Bun is behind it. Only the site's own server knows these headers. */
const REFUSED = [
  [406, { "Accept-Encoding": "*;q=0" }],
  [412, { "If-Match": '"no page has this"' }],
  [416, { "Accept-Encoding": "identity", Range: `bytes=${Number.MAX_SAFE_INTEGER}-` }],
] as const;
const NO_REFUSALS = REFUSED.map(() => "");
/** In front of an address: Blood's answer there while the server stops. */
const WHILE_STOPPING = "\0stopping:";
const PRIVATE_OR_NO_STORE = /\b(?:private|no-store)\b/i;
const enc = new TextEncoder();

type TableVariant = { encoding: 0 | 1 | 2; tag: string; headers: string; validators: string; body: Uint8Array };
type TableEntry = {
  path: string;
  status: number;
  flags: number;
  modified: string;
  location: string;
  /** For each of `REFUSED`, or "" when this address never answers that way. */
  refusals: string[];
  variants: TableVariant[];
};
export type BloodTableInfo = {
  tablePath: string;
  hybrid: boolean;
  complete: boolean;
  bunReasons: string[];
  routeCount: number;
};

type FetchFn = (req: Request) => Response | Promise<Response>;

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

const hasSetCookie = (headers: Headers) => headers.has("set-cookie");
const isUnshareable = (headers: Headers) => {
  const caching = headers.get("cache-control") ?? "";
  // The Markdown of a page is the same for everybody who asks for it. Only a cache in between must not keep it.
  return hasSetCookie(headers) || (caching !== OTHER_FORM_CACHING && PRIVATE_OR_NO_STORE.test(caching));
};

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

const refusalsOf = (fetchFn: FetchFn, urlPath: string, baseHeaders: Record<string, string>): Promise<string[]> =>
  Promise.all(
    REFUSED.map(async ([status, asked]) => {
      const res = await fetchFn(new Request(`http://localhost${urlPath}`, { headers: { ...baseHeaders, ...asked } }));
      return res.status === status ? formatHeaders(res.headers) : "";
    }),
  );

const externalPathFor = (internalPath: string, basePath: string, trailingSlash: boolean) =>
  !basePath
    ? internalPath
    : internalPath === "/"
      ? trailingSlash
        ? `${basePath}/`
        : basePath
      : `${basePath}${internalPath}`;

const toggleSlash = (p: string) => (p.endsWith("/") ? p.slice(0, -1) : `${p}/`);

async function analyzeSite(root: string) {
  const built = await openBuiltSite({ root });
  const { project, distDir, manifest, diskEntries } = built;
  const rt = project.runtime;
  const { config, rules } = rt;
  const liveOutputs = new Set(Object.keys(manifest.routes));
  const bunReasons = Object.entries(manifest.routes).map(
    ([output, route]) =>
      `${outputToPath(output, config.trailingSlash)} needs Bun: ${route.personal ? "personal()" : "live render()"}`,
  );
  for (const path of built.endpointPaths) bunReasons.push(`${path} needs Bun: endpoint`);
  // Only Bun runs code of the site, and that includes what closes a database.
  if (project.rawSite.onShutdown || hasShutdownHook(built.hooks)) bunReasons.push("onShutdown needs Bun");
  if (rt.realtime) bunReasons.push(`${config.basePath + rt.realtime.path} needs Bun: Site.realtime`);
  if (rt.navigation) bunReasons.push("soft navigation needs Bun: Site.navigation");
  if (rt.images && !rt.images.loader) bunReasons.push(`${config.basePath}/_bloodjet/image needs Bun: Site.images`);
  if (rt.detector) bunReasons.push("markdown UA detection needs Bun: Site.markdown.userAgentDetection");
  try {
    if (readdirSync(replacedAssetsFolder(root)).length > 0) bunReasons.push("previous hashed assets need Bun");
  } catch {}

  if (diskEntries.some((e) => /[^\x00-\x7f]/.test(e.path))) {
    bunReasons.push("non-ASCII routes need Bun");
  }

  // Blood passes sites with middleware, redirects, rewrites, header rules, or UA detection to Bun.
  const hasMiddleware = Boolean(rt.middleware || manifest.middleware);
  if (hasMiddleware) bunReasons.push("all routes need Bun: Site.middleware");
  if (rules.redirects.length) bunReasons.push("all routes need Bun: Site.redirects");
  if (rules.rewrites.length) bunReasons.push("all routes need Bun: Site.rewrites");
  if (rules.headers.length) bunReasons.push("all routes need Bun: Site.headers");

  const hasObsRuntime = Boolean(rt.observability || hasObs(root));
  if (hasObsRuntime) bunReasons.push("all routes need Bun: observability");

  const skipAllStatic = hasObsRuntime || hasMiddleware || rules.hasAny || Boolean(rt.detector);
  return { built, rt, distDir: distDir!, diskEntries, liveOutputs, skipAllStatic, bunReasons };
}

type SiteAnalysis = Awaited<ReturnType<typeof analyzeSite>>;

function collectSafeCandidates(info: SiteAnalysis, complete: boolean): string[] {
  const { rt, diskEntries, liveOutputs, skipAllStatic } = info;
  // Sites with middleware, redirects, rewrites, header rules, or observability serve 0 routes from Blood.
  if (skipAllStatic) return [];
  const { config } = rt;
  const candidates = new Set<string>();
  const add = (p: string) => candidates.add(externalPathFor(p, config.basePath, config.trailingSlash));

  for (const e of diskEntries) {
    if (liveOutputs.has("/" + e.name)) continue;
    add(e.path);
    // With Bun there, it answers with these redirects.
    if (!complete) continue;
    if (e.path !== "/" && (e.page || !config.trailingSlash)) add(toggleSlash(e.path));
    if (e.path === "/index.md") add("/.md");
    else if (e.path.endsWith(".md")) {
      add(`${e.path.slice(0, -3)}/index.md`);
      add(`${e.path.slice(0, -3)}/.md`);
    }
  }
  if (complete && config.basePath) candidates.add(config.trailingSlash ? config.basePath : `${config.basePath}/`);
  if (complete) candidates.add(`${config.basePath}/_bloodjet/health`);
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
    // With Bun there, Blood answers only pages and files.
    if (!cap.location || !complete) return [];
    const redirects = async (method: string) =>
      (await fetchFn(new Request(`http://localhost${wire}`, { method }))).status === cap.status;
    const [all, post] = await Promise.all([redirects("PUT"), redirects("POST")]);
    return [
      {
        path: extPath,
        status: cap.status,
        flags: (all ? ENTRY_REDIRECTS_ALL : 0) | (post ? ENTRY_REDIRECTS_POST : 0),
        modified: "",
        location: cap.location,
        refusals: NO_REFUSALS,
        variants: [{ encoding: 0, tag: "", headers: cap.redirectHeaders, validators: "", body: new Uint8Array(0) }],
      },
    ];
  }
  if (cap.status !== 200) return [];

  let flags = 0;
  const out: TableEntry[] = [];
  if (complete && cap.contentType.includes("text/html") && cap.vary.toLowerCase().includes("accept")) {
    const asMarkdown = { Accept: "text/markdown" };
    const mdCap = await captureVariants(fetchFn, wire, asMarkdown, true);
    if (!mdCap.unshareable && mdCap.status === 200 && mdCap.contentType.includes("text/markdown")) {
      flags |= ENTRY_HAS_MD;
      out.push({
        path: `\0md:${extPath}`,
        status: 200,
        flags: 0,
        modified: mdCap.modified,
        location: "",
        refusals: await refusalsOf(fetchFn, wire, asMarkdown),
        variants: mdCap.variants,
      });
    }
  }
  const refusals = complete ? await refusalsOf(fetchFn, wire, {}) : NO_REFUSALS;
  const { modified, variants } = cap;
  out.unshift({ path: extPath, status: 200, flags, modified, location: "", refusals, variants });
  return out;
}

/** Bun gives this page a new nonce each time. The table is the same for everybody, so here a hash allows its style. */
async function refusedMethod(
  method: string,
  accept: string,
  csp?: CompiledCsp,
  look?: ErrorLook,
): Promise<TableVariant[]> {
  const request = new Request("http://localhost/", { method, headers: { Accept: accept } });
  const style = accept === "text/html" ? [cspSha256(errorContent(405, look, method === "POST").css)] : [];
  const answer = runRequestScope({ request, locals: {}, errorLook: look }, () => methodNotAllowed(request));
  const { headers, body } = finish(answer, { csp, staticCspHashes: { style } });
  return [
    { encoding: 0, tag: "", headers: formatHeaders(headers), validators: "", body: await new Response(body).bytes() },
  ];
}

async function writeAtomic(target: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${target}.${Bun.randomUUIDv7()}`;
  await Bun.write(tmp, data);
  await replaceFile(tmp, target);
}

const builtRoots = new Set<string>();

/** A second build in one process runs in its own module graph, so it reads the site's code as it is now. */
export async function buildBloodTable(rootDir: string): Promise<BloodTableInfo> {
  const root = resolve(rootDir);
  if (!builtRoots.has(root)) {
    builtRoots.add(root);
    return writeBloodTable(root);
  }
  using graph = new Bun.ModuleGraph();
  const fresh = await graph.import<typeof import("./table")>(fwPath(import.meta.dir, "./table.ts"));
  return await graph.run(fresh.writeBloodTable, root);
}

export async function writeBloodTable(root: string): Promise<BloodTableInfo> {
  const info = await analyzeSite(root);
  const { built, rt, distDir, diskEntries, liveOutputs, skipAllStatic, bunReasons } = info;
  const { config } = rt;
  const complete = bunReasons.length === 0;
  const bloodDir = `${root}/.bloodjet-cache/blood`;
  const tablePath = `${bloodDir}/table.bjtb`;
  const sortedCandidates = collectSafeCandidates(info, complete);

  if (!skipAllStatic) {
    const staticFiles = new Map<string, Blob>();
    for (const e of diskEntries)
      if (!liveOutputs.has("/" + e.name)) staticFiles.set("/" + e.name, Bun.file(`${distDir}/${e.name}`));
    const f404 = Bun.file(`${distDir}/404.html`);
    if (complete && (await f404.exists())) staticFiles.set("/404.html", f404);
    await prepare(root, staticFiles);
  }

  const entries: TableEntry[] = [];
  let err404: [TableVariant[], TableVariant[]] = [[], []];
  let err405: TableVariant[][] = [[], [], []];
  let errOutside: TableVariant[] = [];
  let unacceptable404 = "";
  let authored404 = false;

  if (!skipAllStatic) {
    const app = await createAppHandler({ root, nativeRoutes: false }, built);
    const healthExtPath = `${config.basePath}/_bloodjet/health`;
    const probed = new Array<TableEntry[]>(sortedCandidates.length);
    await mapPool(sortedCandidates, 32, async (extPath, idx) => {
      probed[idx] = await probeCandidate(app.fetch, extPath, complete, complete && extPath === healthExtPath);
    });
    for (const group of probed) entries.push(...group);

    if (complete) {
      const refuse = () => finish(healthRes("GET", true), { csp: rt.csp });
      const { status, variants } = await captureVariants(refuse, healthExtPath, {}, false);
      const path = WHILE_STOPPING + healthExtPath;
      entries.push({ path, status, flags: 0, modified: "", location: "", refusals: NO_REFUSALS, variants });
      const f404 = Bun.file(`${distDir}/404.html`);
      if (await f404.exists()) authored404 = isAuthoredStatus(await f404.text());
      const missingPath = `${config.basePath}/__bloodjet_missing_probe__`;
      const accepts = ["text/html", "text/plain"] as const;
      err404 = (await Promise.all(
        accepts.map(async (Accept) => (await captureVariants(app.fetch, missingPath, { Accept }, true, true)).variants),
      )) as [TableVariant[], TableVariant[]];
      [unacceptable404 = ""] = await refusalsOf(app.fetch, missingPath, { Accept: "text/html" });
      if (config.basePath) {
        const outside = await captureVariants(app.fetch, "/", { Accept: "text/plain" }, false, true);
        errOutside = outside.variants;
      }
      err405 = await Promise.all([
        refusedMethod("PUT", "text/html", rt.csp, built.manifest.errorLook),
        refusedMethod("PUT", "text/plain", rt.csp, built.manifest.errorLook),
        refusedMethod("POST", "text/html", rt.csp, built.manifest.errorLook),
      ]);
    }
  }

  const w = makeWriter();
  w.push(enc.encode(TABLE_MAGIC));
  w.u32(authored404 ? FLAG_AUTHORED_404 : 0);
  w.u32(entries.length);
  w.str(formatHeaders(finish(new Response(null, { status: 400 }), { csp: rt.csp }).headers));
  w.str(unacceptable404);
  w.variants(err404[0]);
  w.variants(err404[1]);
  for (const variants of err405) w.variants(variants);
  w.str(config.basePath);
  w.variants(errOutside);
  for (const e of entries) {
    w.str(e.path);
    w.u16(e.status);
    w.u8(e.flags);
    w.str(e.modified);
    w.str(e.location);
    for (const headers of e.refusals) w.str(headers);
    w.variants(e.variants);
  }
  const payload = w.finish();
  const encoded = Buffer.concat([payload, buildTrailer(0, payload.byteLength, crc32(payload))]);

  await mkdir(bloodDir, { recursive: true });
  await writeAtomic(tablePath, encoded);
  return { tablePath, hybrid: !complete, complete, bunReasons, routeCount: entries.length };
}
