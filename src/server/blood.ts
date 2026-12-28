import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmod, copyFile, lstat, mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { crc32 } from "node:zlib";
import { isAuthoredStatus, statusResponse } from "./status";
import { hash } from "../core/cache";
import { asset, fileHeaders, httpCache, prepare } from "../http/delivery";
import { scanEndpoints } from "../routing/endpoints";
import { errorOutputs, manifestPath, mapPool } from "../core/constants";
import { importSiteEntry } from "../site/load";
import { compileRules, resolveConfig } from "../routing/rules";
import { serverLine } from "../core/terminal";
import { parseWorkerCount } from "../build/workers";

const nativeDir = resolve(import.meta.dir, "../../native");
const staticPkgDir = resolve(nativeDir, "static");
const MW_ERR =
  "--engine blood cannot serve a site with Site.middleware because a static listener cannot protect static pages. Use 'bloodjet start' with Bun.";

export const bloodVersion = (
  await Bun.file(nativeDir + "/blood.version")
    .text()
    .catch(() => "0.0.25")
).trim();

const supportedTarget =
  (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) ||
  (process.platform === "darwin" && process.arch === "arm64");

async function prepareBloodSite(root: string): Promise<{ indexPath: string; hybrid: boolean }> {
  let config = resolveConfig({}, root),
    rules = compileRules({}),
    srcDir = resolve(root),
    hasRealtime = false;
  try {
    const resolved = await importSiteEntry(root);
    srcDir = resolved.srcDir;
    const { site } = resolved;
    if (site.middleware) throw new Error(MW_ERR);
    hasRealtime = Boolean(site.realtime);
    config = resolveConfig(site, resolved.root);
    rules = compileRules(site);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("Could not find site.tsx"))) throw error;
  }

  if (rules.hasAny || config.basePath || !config.trailingSlash)
    throw new Error(
      "--engine blood supports default static sites only. Use the default Bun engine for custom basePath, trailingSlash, rules, or delivery options.",
    );

  const dir = resolve(root, config.distDir);
  if (!(await Bun.file(dir + "/index.html").exists())) throw new Error("Build the site first");
  const manifest = Bun.file(dir + manifestPath);
  const hasManifest = (await manifest.exists()) && manifest.size > 0;
  const liveOutputs = new Set<string>();
  let hasLivePages = false;
  if (hasManifest) {
    let mw = false;
    try {
      const parsed = JSON.parse(await manifest.text()) as {
        middleware?: boolean;
        routes?: Record<string, unknown>;
      };
      mw = !!parsed.middleware;
      if (parsed.routes) {
        for (const outputKey of Object.keys(parsed.routes)) {
          liveOutputs.add(outputKey);
          hasLivePages = true;
        }
      }
    } catch {
      // Missing or unreadable manifest simply falls through to endpoint scan.
    }
    if (mw) throw new Error(MW_ERR);
  }
  let hasEndpoints = scanEndpoints(resolve(root), srcDir).length > 0;
  if (!hasEndpoints) {
    const { hasFileEndpoints } = await import("../routing/route-scan");
    hasEndpoints = hasFileEndpoints(resolve(root));
  }
  const hybrid = hasLivePages || hasEndpoints || hasRealtime;

  const distFiles = new Map<string, Blob>();
  for (const raw of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    const name = raw.replaceAll("\\", "/");
    const key = "/" + name;
    if (name !== "404.html" && errorOutputs.has(key)) continue;
    if (hybrid && (name === "404.html" || liveOutputs.has(key) || key === manifestPath)) continue;
    distFiles.set(key, Bun.file(dir + "/" + name));
  }
  await prepare(root, distFiles);

  let authored = false;
  const cache = httpCache(root),
    distEntries = [...distFiles.entries()],
    rows = new Array(distEntries.length);
  await mapPool(distEntries, 32, async ([key, blob], idx) => {
    const name = key.slice(1),
      sourceFile = dir + "/" + name,
      raw = await blob.bytes(),
      digest = hash(raw);
    const missing = name === "404.html",
      path = missing ? "" : key.replace(/\/index\.html$/, "/");
    if (missing) authored = isAuthoredStatus(new TextDecoder().decode(raw));
    const headers = fileHeaders(key, config.localAssetPrefix, missing ? "no-store" : "no-cache");
    const serve = await asset(cache, blob, missing ? { ...headers, Vary: "Accept" } : headers, missing ? 404 : 200);
    const variants = [];
    for (const encoding of ["identity", "br", "gzip"]) {
      const res = serve(new Request("http://localhost/", { headers: { "Accept-Encoding": encoding } }));
      if ((res.headers.get("content-encoding") ?? "identity") !== encoding) continue;
      const tag = res.headers.get("etag")!;
      const source =
        encoding === "identity"
          ? sourceFile
          : `${root}/.bloodjet-cache/http/${digest}-${tag.slice(1, -1)}.${encoding === "br" ? "br" : "gz"}`;
      const bytes = encoding === "identity" ? raw : await Bun.file(source).bytes();
      let headers = "",
        validators = "";
      for (const [k, v] of res.headers) {
        if (k === "content-length") continue;
        headers += `${k}: ${v}\r\n`;
        if (k !== "content-encoding" && k !== "content-type" && k !== "accept-ranges") validators += `${k}: ${v}\r\n`;
      }
      variants.push({ encoding, source, crc: crc32(bytes), tag, headers, validators });
    }
    const mtime = "lastModified" in blob ? Number(blob.lastModified) : NaN;
    rows[idx] = {
      path,
      modified: mtime <= Date.now() ? new Date(Math.floor(mtime / 1000) * 1000).toUTCString() : "",
      variants,
    };
  });

  const bloodDir = root + "/.bloodjet-cache/blood",
    indexPath = bloodDir + "/index.json",
    temp = `${indexPath}.${Bun.randomUUIDv7()}`;
  await mkdir(bloodDir, { recursive: true });
  const method = statusResponse(405);
  const html = await method.text();
  const headers = Array.from(method.headers, ([k, v]) => `${k}: ${v}\r\n`).join("");
  const method_html = `${headers}Content-Length: ${Buffer.byteLength(html)}\r\n\r\n${html}`;
  await Bun.write(temp, JSON.stringify({ rows, authored, method_html }));
  await rename(temp, indexPath);
  return { indexPath, hybrid };
}

export async function prepareBloodIndex(root: string) {
  return (await prepareBloodSite(root)).indexPath;
}

function findCompiler(root: string) {
  const candidates = [
    Bun.env.BLOODJET_BLOOD,
    root + "/.bloodjet-cache/blood/toolchain/blood",
    Bun.which("blood", { PATH: Bun.env.PATH ?? "" }) ?? undefined,
  ];
  for (const c of candidates) {
    if (!c) continue;
    const exe =
      c.includes("/") || c.includes("\\") ? resolve(c) : (Bun.which(c, { PATH: Bun.env.PATH ?? "" }) ?? resolve(c));
    try {
      const check = Bun.spawnSync([exe, "--version"], { stdout: "pipe", stderr: "pipe" });
      if (check.exitCode === 0 && check.stdout.toString().includes(`blood ${bloodVersion} `)) return exe;
    } catch {
      // Candidate binary not executable or absent; try next search path.
    }
  }
}

const BLOOD_BUILD_FLAGS = ["build", "--release", "--opt", "3"] as const;

export function bloodCacheDir(root: string): string {
  const explicit = Bun.env.BLOODJET_BLOOD_CACHE?.trim();
  if (explicit) return resolve(explicit);
  const xdg = Bun.env.XDG_CACHE_HOME?.trim();
  if (xdg) return resolve(xdg, "bloodjet", "blood");
  const home = homedir();
  if (home) {
    return process.platform === "darwin"
      ? resolve(home, "Library", "Caches", "bloodjet", "blood")
      : resolve(home, ".cache", "bloodjet", "blood");
  }
  return resolve(root, ".bloodjet-cache", "blood");
}

function assertOwnedNotWritableByOthers(target: string, st: { uid: number; mode: number }, kind: string) {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`Refusing to use Blood ${kind} "${target}": not owned by current user.`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error(`Refusing to use Blood ${kind} "${target}": writable by group or others.`);
  }
}

async function assertSafeCacheDir(dir: string) {
  try {
    const st = await lstat(dir);
    if (!st.isDirectory()) throw new Error(`Refusing to use Blood cache dir "${dir}": not a directory.`);
    assertOwnedNotWritableByOthers(dir, st, "cache dir");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw err;
  }
}

async function checkSafeCachedBinary(cacheDir: string, cached: string): Promise<boolean> {
  await assertSafeCacheDir(cacheDir);
  try {
    const st = await lstat(cached);
    if (!st.isFile()) throw new Error(`Refusing to run cached Blood binary "${cached}": not a regular file.`);
    assertOwnedNotWritableByOthers(cached, st, "cached binary");
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

export async function resolveBloodBinary(root: string, options?: { onCompile?: () => void }) {
  const override = Bun.env.BLOODJET_BLOOD_BIN;
  if (override) {
    const resolved = resolve(override);
    if (!(await Bun.file(resolved).exists())) throw new Error(`BLOODJET_BLOOD_BIN does not exist: ${override}`);
    return resolved;
  }
  if (!supportedTarget)
    throw new Error(
      `--engine blood has no pinned Blood ${bloodVersion} target for ${process.platform}/${process.arch}. Omit --engine blood to use the default Bun engine.`,
    );

  const [pkg, lock, src] = await Promise.all(
    ["package.blood", "package.lock", "src/main.blood"].map((f) => Bun.file(`${staticPkgDir}/${f}`).text()),
  );
  const cacheDir = bloodCacheDir(root);
  const cacheKey = hash(
    `${bloodVersion}:${process.platform}:${process.arch}:${BLOOD_BUILD_FLAGS.join(" ")}:${pkg}:${lock}:${src}`,
  );
  const cached = `${cacheDir}/bloodjet-static-${cacheKey}`;
  if (await checkSafeCachedBinary(cacheDir, cached)) return cached;

  const compiler = findCompiler(root);
  if (!compiler)
    throw new Error(
      `--engine blood needs a prebuilt binary (BLOODJET_BLOOD_BIN) or Blood ${bloodVersion}. Run ${nativeDir}/setup.sh to install pinned Blood ${bloodVersion}, or omit --engine blood to use the default Bun engine.`,
    );

  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await assertSafeCacheDir(cacheDir);
  options?.onCompile?.();

  const tag = `${process.pid}-${Bun.randomUUIDv7()}`;
  const buildDir = `${cacheDir}/build-${tag}`;
  const staged = `${cached}.tmp-${tag}`;
  try {
    await mkdir(buildDir + "/src", { recursive: true, mode: 0o700 });
    await Promise.all(
      ["package.blood", "package.lock", "src/main.blood"].map((f) =>
        copyFile(`${staticPkgDir}/${f}`, `${buildDir}/${f}`),
      ),
    );
    const out = buildDir + "/bloodjet-static";
    for (const args of [
      ["pkg", "fetch"],
      [...BLOOD_BUILD_FLAGS, "-o", out],
    ]) {
      const step = Bun.spawnSync([compiler, ...args], { cwd: buildDir, stdout: "pipe", stderr: "pipe" });
      if (step.exitCode !== 0) {
        const detail = (step.stderr.toString() || step.stdout.toString()).trim();
        const missingClang =
          args[0] === "build" &&
          (!Bun.which("clang", { PATH: Bun.env.PATH ?? "" }) || /clang|linker|\bcc\b|not found/i.test(detail));
        if (missingClang) {
          const installHint =
            process.platform === "darwin"
              ? 'Install Xcode Command Line Tools ("xcode-select --install")'
              : 'Install clang and lld (e.g. "sudo apt install clang lld")';
          throw new Error(
            `--engine blood requires clang to compile the native Blood binary. ${installHint}, set BLOODJET_BLOOD_BIN to a prebuilt binary, or omit --engine blood to use the default Bun engine.`,
          );
        }
        throw new Error(`Blood ${args[0]} failed:\n${detail}`);
      }
    }
    await chmod(out, 0o755);
    await rename(out, staged);
    await rename(staged, cached);
    await checkSafeCachedBinary(cacheDir, cached);
    return cached;
  } finally {
    await rm(staged, { force: true });
    await rm(buildDir, { recursive: true, force: true });
  }
}

function freePort(hostname: string) {
  const probe = Bun.serve({ hostname, port: 0, fetch: () => new Response() });
  const port = probe.port!;
  void probe.stop(true);
  return port;
}

export type BloodServer = { url: URL; workers: number; stop(force?: boolean): Promise<void>; [Symbol.dispose](): void };

const ipv4Pattern = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

async function resolveBloodHost(raw: string) {
  const host = raw.trim();
  if (host === "localhost") return "127.0.0.1";
  if (ipv4Pattern.test(host)) return host;
  if (host.includes(":"))
    throw new Error(
      `--engine blood only supports IPv4 HOST addresses (got "${host}"). Omit --engine blood to use the default Bun engine for IPv6.`,
    );
  try {
    const match = (await Bun.dns.lookup(host, { family: 4 })).find((r) => ipv4Pattern.test(r.address));
    if (match) return match.address;
  } catch {
    // DNS lookup failure handled by the explicit IPv4 error thrown below.
  }
  throw new Error(
    `--engine blood could not resolve HOST "${host}" to an IPv4 address. Pass an IPv4 HOST or use the default Bun engine.`,
  );
}

async function bootBlood(root: string, port: number) {
  const host = await resolveBloodHost(Bun.env.HOST ?? "127.0.0.1");
  const [{ indexPath, hybrid }, binary] = [
    await prepareBloodSite(root),
    await resolveBloodBinary(root, {
      onCompile: () => console.log(`Compiling Blood ${bloodVersion} native engine (cached for future starts)...`),
    }),
  ];
  const listenPort = port || freePort(host);
  return { host, indexPath, hybrid, binary, listenPort, url: new URL(`http://${host}:${listenPort}/`) };
}

export async function startBlood(root: string, port: number, workersSetting?: string): Promise<BloodServer> {
  const { host, indexPath, hybrid, binary, listenPort, url } = await bootBlood(root, port);
  let upstreamServer: Bun.Server<unknown> | undefined;
  let upstreamAddr = "";
  if (hybrid) {
    const { start } = await import("./serve");
    const prevHost = Bun.env.HOST;
    Bun.env.HOST = "127.0.0.1";
    try {
      upstreamServer = await start(root, 0, false);
    } finally {
      if (prevHost === undefined) delete Bun.env.HOST;
      else Bun.env.HOST = prevHost;
    }
    upstreamAddr = `127.0.0.1:${upstreamServer.port}`;
  }

  const count = workersSetting ? parseWorkerCount(workersSetting) : 1;
  const children: Bun.Subprocess<"ignore", "inherit", "pipe">[] = [],
    errors: string[] = [];

  for (let i = 0; i < count; i++) {
    const child = Bun.spawn([binary], {
      cwd: root,
      env: {
        ...process.env,
        HOST: host,
        PORT: String(listenPort),
        BLOODJET_INDEX: indexPath,
        BLOODJET_REUSEPORT: count > 1 ? "1" : "0",
        ...(upstreamAddr ? { BLOODJET_UPSTREAM: upstreamAddr } : {}),
      },
      stdio: ["ignore", "inherit", "pipe"],
    });
    void new Response(child.stderr).text().then((t) => {
      if (t.trim()) errors.push(t.trim());
    });
    children.push(child);
  }

  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (children.some((c) => c.exitCode !== null)) break;
    try {
      if ((await fetch(url, { method: "HEAD" })).status < 500) {
        ready = true;
        break;
      }
    } catch {
      // Server not accepting connections yet; retry after short sleep.
    }
    await Bun.sleep(25);
  }
  const stop = async (force = false) => {
    for (const c of children) if (c.exitCode === null) c.kill(force ? "SIGKILL" : "SIGTERM");
    await Promise.all(children.map((c) => c.exited));
    if (upstreamServer) {
      await upstreamServer.stop(force);
      upstreamServer = undefined;
    }
  };
  if (!ready) {
    await stop(true);
    throw new Error(`Blood server failed to start${errors.length ? `:\n${errors.join("\n")}` : ""}`);
  }
  return {
    url,
    workers: count,
    stop,
    [Symbol.dispose]() {
      void stop(true);
    },
  };
}

const cstr = (v: string) => new TextEncoder().encode(v + "\0");
const ptrArr = (bufs: Uint8Array[]) => {
  const arr = new BigUint64Array(bufs.length + 1);
  for (let i = 0; i < bufs.length; i++) arr[i] = BigInt(ptr(bufs[i]));
  return arr;
};

let _execPins: unknown[] | undefined;

export async function execBlood(root: string, port: number): Promise<never | void> {
  const { host, indexPath, hybrid, binary, listenPort, url } = await bootBlood(root, port);
  if (hybrid) {
    const server = await startBlood(root, port, "1");
    console.log(serverLine("start (blood)", server.url));
    const shutdown = () => void server.stop().then(() => process.exit());
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    await new Promise(() => {});
  }
  const libName =
    process.platform === "darwin" ? "libSystem.B.dylib" : process.platform === "linux" ? "libc.so.6" : null;
  if (!libName) return;
  let libc: ReturnType<
    typeof dlopen<{
      chdir: { args: [FFIType.ptr]; returns: FFIType.i32 };
      execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr]; returns: FFIType.i32 };
    }>
  >;
  try {
    libc = dlopen(libName, {
      chdir: { args: [FFIType.ptr], returns: FFIType.i32 },
      execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
  } catch {
    return;
  }

  const envMap: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) envMap[k] = v;
  Object.assign(envMap, { HOST: host, PORT: String(listenPort), BLOODJET_INDEX: indexPath, BLOODJET_REUSEPORT: "0" });

  const origCwd = process.cwd();
  const binBuf = cstr(binary),
    rootBuf = cstr(root),
    argvBufs = [binBuf];
  const envBufs = Object.entries(envMap).map(([k, v]) => cstr(`${k}=${v}`));
  const argvPtrs = ptrArr(argvBufs),
    envPtrs = ptrArr(envBufs);
  _execPins = [binBuf, rootBuf, argvBufs, envBufs, argvPtrs, envPtrs];
  try {
    console.log(serverLine("start (blood)", url));
    if (libc.symbols.chdir(ptr(rootBuf)) !== 0) return;
    libc.symbols.execve(ptr(binBuf), ptr(argvPtrs), ptr(envPtrs));
    try {
      process.chdir(origCwd);
    } catch {
      // Best-effort restore after execve failure.
    }
  } finally {
    _execPins = undefined;
    libc.close();
  }
}
