import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { crc32 } from "node:zlib";
import { hash } from "./cache";
import { asset, fileHeaders, httpCache, prepare } from "./delivery";
import type { Site } from "./index";
import { scanEndpoints } from "./live";
import { errorOutputs, manifestPath, mapPool, resolveSiteEntry } from "./render";
import { compileRules, resolveConfig } from "./rules";
import { serverLine } from "./terminal";
import { parseWorkerCount } from "./workers";

const nativeDir = resolve(import.meta.dir, "../native");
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

export async function prepareBloodIndex(root: string) {
  let config = resolveConfig({}, root),
    rules = compileRules({}),
    srcDir = resolve(root);
  try {
    const resolved = resolveSiteEntry(root);
    srcDir = resolved.srcDir;
    const site: Site = resolved.entry ? (await import(resolved.entry)).default : {};
    if (site.middleware) throw new Error(MW_ERR);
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
  const hasLivePages = (await manifest.exists()) && manifest.size > 0;
  if (hasLivePages) {
    let mw = false;
    try {
      mw = !!(JSON.parse(await manifest.text()) as { middleware?: boolean }).middleware;
    } catch {}
    if (mw) throw new Error(MW_ERR);
  }
  let hasEndpoints = scanEndpoints(resolve(root), srcDir).length > 0;
  if (!hasEndpoints) {
    const { hasFileEndpoints } = await import("./routes");
    hasEndpoints = hasFileEndpoints(resolve(root));
  }
  if (hasLivePages || hasEndpoints)
    throw new Error(
      "--engine blood serves static sites only. Use the default Bun engine for live pages and API endpoints.",
    );

  const distFiles = new Map<string, Blob>();
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    if (name !== "404.html" && errorOutputs.has("/" + name)) continue;
    distFiles.set("/" + name, Bun.file(dir + "/" + name));
  }
  await prepare(root, distFiles);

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
    const serve = await asset(
      cache,
      blob,
      fileHeaders(key, config.localAssetPrefix, missing ? "no-store" : "no-cache"),
      missing ? 404 : 200,
    );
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
  await Bun.write(temp, JSON.stringify(rows));
  await rename(temp, indexPath);
  return indexPath;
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
    } catch {}
  }
}

export async function resolveBloodBinary(root: string) {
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
  const bloodDir = root + "/.bloodjet-cache/blood";
  const cached = `${bloodDir}/bloodjet-static-${hash(`${bloodVersion}:${process.platform}:${process.arch}:${pkg}:${lock}:${src}`)}`;
  if (await Bun.file(cached).exists()) return cached;

  const compiler = findCompiler(root);
  if (!compiler)
    throw new Error(
      `--engine blood needs a prebuilt binary (BLOODJET_BLOOD_BIN) or Blood ${bloodVersion}. Run ${nativeDir}/setup.sh to install pinned Blood ${bloodVersion}, or omit --engine blood to use the default Bun engine.`,
    );

  const buildDir = `${bloodDir}/build-${Bun.randomUUIDv7()}`;
  try {
    await mkdir(buildDir + "/src", { recursive: true });
    await Promise.all(
      ["package.blood", "package.lock", "src/main.blood"].map((f) =>
        copyFile(`${staticPkgDir}/${f}`, `${buildDir}/${f}`),
      ),
    );
    const out = buildDir + "/bloodjet-static";
    for (const args of [
      ["pkg", "fetch"],
      ["build", "--release", "--opt", "3", "-o", out],
    ]) {
      const step = Bun.spawnSync([compiler, ...args], { cwd: buildDir, stdout: "pipe", stderr: "pipe" });
      if (step.exitCode !== 0)
        throw new Error(`Blood ${args[0]} failed:\n${step.stderr.toString() || step.stdout.toString()}`);
    }
    await chmod(out, 0o755);
    await rename(out, cached);
    return cached;
  } finally {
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
  } catch {}
  throw new Error(
    `--engine blood could not resolve HOST "${host}" to an IPv4 address. Pass an IPv4 HOST or use the default Bun engine.`,
  );
}

async function bootBlood(root: string, port: number) {
  const host = await resolveBloodHost(Bun.env.HOST ?? "127.0.0.1");
  const [indexPath, binary] = [await prepareBloodIndex(root), await resolveBloodBinary(root)];
  const listenPort = port || freePort(host);
  return { host, indexPath, binary, listenPort, url: new URL(`http://${host}:${listenPort}/`) };
}

export async function startBlood(root: string, port: number, workersSetting?: string): Promise<BloodServer> {
  const { host, indexPath, binary, listenPort, url } = await bootBlood(root, port);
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
    } catch {}
    await Bun.sleep(25);
  }
  const stop = async (force = false) => {
    for (const c of children) if (c.exitCode === null) c.kill(force ? "SIGKILL" : "SIGTERM");
    await Promise.all(children.map((c) => c.exited));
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
  const { host, indexPath, binary, listenPort, url } = await bootBlood(root, port);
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
    } catch {}
  } finally {
    _execPins = undefined;
    libc.close();
  }
}
