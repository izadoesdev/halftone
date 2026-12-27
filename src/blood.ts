import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { crc32 } from "node:zlib";
import { assetPrefix, errorOutputs, manifestPath, resolveSiteEntry } from "./build";
import { hash } from "./cache";
import { asset, httpCache, prepare } from "./delivery";
import { compileRules, resolveConfig } from "./rules";
import type { Site } from "./index";

const nativeDir = resolve(import.meta.dir, "../native");
const staticPkgDir = resolve(nativeDir, "static");

/** Pinned Blood compiler version required for --engine blood. */
export const bloodVersion = (
  await Bun.file(nativeDir + "/blood.version")
    .text()
    .catch(() => "0.0.25")
).trim();

const supportedTarget =
  (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) ||
  (process.platform === "darwin" && process.arch === "arm64");

function fileHeaders(key: string, localAssetPrefix = assetPrefix, revalidate = "no-cache") {
  const immutable = key.startsWith(localAssetPrefix) || key.startsWith(assetPrefix);
  return {
    "Content-Type": Bun.file(key).type,
    "Cache-Control": immutable ? "public,max-age=31536000,immutable" : revalidate,
    "X-Content-Type-Options": "nosniff",
  };
}

const endpointFile =
  /^api(?:\/(?:[a-z0-9-]+|\[[a-zA-Z]\w*\]))*(?:\/(?:[a-z0-9-]+|\[(?:\.\.\.)?[a-zA-Z]\w*\]|\[\[\.\.\.[a-zA-Z]\w*\]\]))\.ts$/;

/** Ensure the site is static-only, repair any missing/corrupt HTTP cache sidecars, and write the Blood index. */
export async function prepareBloodIndex(root: string) {
  let config = resolveConfig({}, root);
  let rules = compileRules({});
  let srcDir = resolve(root);
  try {
    const resolved = resolveSiteEntry(root);
    srcDir = resolved.srcDir;
    const { default: site }: { default: Site } = await import(resolved.entry);
    config = resolveConfig(site, resolved.root);
    rules = compileRules(site);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith("Could not find site.tsx"))) throw error;
  }

  if (
    rules.hasAny ||
    config.basePath ||
    !config.trailingSlash ||
    config.skipTrailingSlashRedirect ||
    !config.compress ||
    !config.generateEtags
  ) {
    throw new Error(
      "--engine blood supports default static sites only. Use the default Bun engine for custom basePath, trailingSlash, rules, or delivery options.",
    );
  }

  const dir = resolve(root, config.distDir);
  if (!(await Bun.file(dir + "/index.html").exists())) throw new Error("Build the site first");
  const manifest = Bun.file(dir + manifestPath);
  const hasLivePages = (await manifest.exists()) && manifest.size > 0;
  let hasEndpoints = false;
  const apiDirs = srcDir !== resolve(root) ? [root, srcDir] : [root];
  for (const apiDir of apiDirs) {
    for (const name of new Bun.Glob("api/**/*.ts").scanSync({ cwd: apiDir })) {
      if (endpointFile.test(name)) {
        hasEndpoints = true;
        break;
      }
    }
    if (hasEndpoints) break;
  }
  if (hasLivePages || hasEndpoints) {
    throw new Error(
      "--engine blood serves static sites only. Use the default Bun engine for live pages and API endpoints.",
    );
  }

  const distFiles = new Map<string, Blob>();
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: dir })) {
    if (name !== "404.html" && errorOutputs.has("/" + name)) continue;
    distFiles.set("/" + name, Bun.file(dir + "/" + name));
  }
  // Verify and repair any missing or damaged .br/.gz sidecars before Blood loads them.
  await prepare(root, distFiles);

  const cache = httpCache(root);
  const distEntries = [...distFiles.entries()];
  const rows = new Array(distEntries.length);
  let nextRow = 0;
  const rowConcurrency = Math.min(32, Math.max(1, distEntries.length));
  await Promise.all(
    Array.from({ length: rowConcurrency }, async () => {
      while (nextRow < distEntries.length) {
        const idx = nextRow++;
        const [key, blob] = distEntries[idx];
        const name = key.slice(1);
        const sourceFile = dir + "/" + name;
        const raw = await blob.bytes();
        const digest = hash(raw);
        const missing = name === "404.html";
        const path = missing ? "" : key.replace(/\/index\.html$/, "/");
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
          let headers = "";
          let validators = "";
          for (const [headerName, value] of res.headers) {
            if (headerName === "content-length") continue;
            headers += `${headerName}: ${value}\r\n`;
            if (headerName !== "content-encoding" && headerName !== "content-type" && headerName !== "accept-ranges") {
              validators += `${headerName}: ${value}\r\n`;
            }
          }
          variants.push({ encoding, source, crc: crc32(bytes), tag, headers, validators });
        }
        const mtime = "lastModified" in blob ? Number(blob.lastModified) : NaN;
        const modified = mtime <= Date.now() ? new Date(Math.floor(mtime / 1000) * 1000).toUTCString() : "";
        rows[idx] = { path, modified, variants };
      }
    }),
  );

  const bloodDir = root + "/.bloodjet-cache/blood";
  await mkdir(bloodDir, { recursive: true });
  const indexPath = bloodDir + "/index.json";
  const temp = indexPath + "." + Bun.randomUUIDv7();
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
  for (const candidate of candidates) {
    if (!candidate) continue;
    const executable =
      candidate.includes("/") || candidate.includes("\\")
        ? resolve(candidate)
        : (Bun.which(candidate, { PATH: Bun.env.PATH ?? "" }) ?? resolve(candidate));
    try {
      const check = Bun.spawnSync([executable, "--version"], { stdout: "pipe", stderr: "pipe" });
      if (check.exitCode === 0 && check.stdout.toString().includes(`blood ${bloodVersion} `)) {
        return executable;
      }
    } catch {}
  }
}

async function sourceKey() {
  const [pkg, lock, src] = await Promise.all([
    Bun.file(staticPkgDir + "/package.blood").text(),
    Bun.file(staticPkgDir + "/package.lock").text(),
    Bun.file(staticPkgDir + "/src/main.blood").text(),
  ]);
  return hash(`${bloodVersion}:${process.platform}:${process.arch}:${pkg}:${lock}:${src}`);
}

/** Locate a prebuilt Blood static binary, or compile and cache it with pinned Blood 0.0.25. */
export async function resolveBloodBinary(root: string) {
  const override = Bun.env.BLOODJET_BLOOD_BIN;
  if (override) {
    const resolved = resolve(override);
    if (!(await Bun.file(resolved).exists())) {
      throw new Error(`BLOODJET_BLOOD_BIN does not exist: ${override}`);
    }
    return resolved;
  }

  if (!supportedTarget) {
    throw new Error(
      `--engine blood has no pinned Blood ${bloodVersion} target for ${process.platform}/${process.arch}. Omit --engine blood to use the default Bun engine.`,
    );
  }

  const bloodDir = root + "/.bloodjet-cache/blood";
  const cached = `${bloodDir}/bloodjet-static-${await sourceKey()}`;
  if (await Bun.file(cached).exists()) return cached;

  const compiler = findCompiler(root);
  if (!compiler) {
    throw new Error(
      `--engine blood needs a prebuilt binary (BLOODJET_BLOOD_BIN) or Blood ${bloodVersion}. Run ${nativeDir}/setup.sh to install pinned Blood ${bloodVersion}, or omit --engine blood to use the default Bun engine.`,
    );
  }

  await mkdir(bloodDir, { recursive: true });
  const buildDir = `${bloodDir}/build-${Bun.randomUUIDv7()}`;
  try {
    await mkdir(buildDir + "/src", { recursive: true });
    await Promise.all([
      copyFile(staticPkgDir + "/package.blood", buildDir + "/package.blood"),
      copyFile(staticPkgDir + "/package.lock", buildDir + "/package.lock"),
      copyFile(staticPkgDir + "/src/main.blood", buildDir + "/src/main.blood"),
    ]);
    const out = buildDir + "/bloodjet-static";
    // A fresh machine has none of the locked packages yet, and the build does not download them.
    for (const args of [
      ["pkg", "fetch"],
      ["build", "--release", "--opt", "3", "-o", out],
    ]) {
      const step = Bun.spawnSync([compiler, ...args], { cwd: buildDir, stdout: "pipe", stderr: "pipe" });
      if (step.exitCode !== 0) {
        throw new Error(`Blood ${args[0]} failed:\n${step.stderr.toString() || step.stdout.toString()}`);
      }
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

export type BloodServer = {
  url: URL;
  workers: number;
  stop(force?: boolean): Promise<void>;
  [Symbol.dispose](): void;
};

const ipv4Pattern = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

async function resolveBloodHost(raw: string) {
  const host = raw.trim();
  if (host === "localhost") return "127.0.0.1";
  if (ipv4Pattern.test(host)) return host;
  if (host.includes(":")) {
    throw new Error(
      `--engine blood only supports IPv4 HOST addresses (got "${host}"). Omit --engine blood to use the default Bun engine for IPv6.`,
    );
  }
  try {
    const records = await Bun.dns.lookup(host, { family: 4 });
    const match = records.find((record) => ipv4Pattern.test(record.address));
    if (match) return match.address;
  } catch {}
  throw new Error(
    `--engine blood could not resolve HOST "${host}" to an IPv4 address. Pass an IPv4 HOST or use the default Bun engine.`,
  );
}

/** Serve a static Bloodjet build with the optional native Blood listener. */
export async function startBlood(root: string, port: number, workersSetting?: string): Promise<BloodServer> {
  const host = await resolveBloodHost(Bun.env.HOST ?? "127.0.0.1");
  const indexPath = await prepareBloodIndex(root);
  const binary = await resolveBloodBinary(root);

  let count = 1;
  if (workersSetting) {
    count = workersSetting === "max" ? navigator.hardwareConcurrency : Number(workersSetting);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('WORKERS must be a positive number or "max"');
    if (process.platform !== "linux" && count > 1) {
      console.warn("WORKERS needs Linux. Starting one process.");
      count = 1;
    }
  }

  const listenPort = port || freePort(host);
  const reuse = count > 1;
  const children: Bun.Subprocess<"ignore", "inherit", "pipe">[] = [];
  const errors: string[] = [];

  for (let i = 0; i < count; i++) {
    const child = Bun.spawn([binary], {
      cwd: root,
      env: {
        ...process.env,
        HOST: host,
        PORT: String(listenPort),
        BLOODJET_INDEX: indexPath,
        BLOODJET_REUSEPORT: reuse ? "1" : "0",
      },
      stdio: ["ignore", "inherit", "pipe"],
    });
    void new Response(child.stderr).text().then((text) => {
      if (text.trim()) errors.push(text.trim());
    });
    children.push(child);
  }

  const url = new URL(`http://${host}:${listenPort}/`);
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (children.some((child) => child.exitCode !== null)) break;
    try {
      const res = await fetch(url, { method: "HEAD" });
      if (res.status < 500) {
        ready = true;
        break;
      }
    } catch {}
    await Bun.sleep(25);
  }

  const stop = async (force = false) => {
    for (const child of children) {
      if (child.exitCode === null) child.kill(force ? "SIGKILL" : "SIGTERM");
    }
    await Promise.all(children.map((child) => child.exited));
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

function encodeCStr(value: string) {
  return new TextEncoder().encode(value + "\0");
}

function buildPtrArray(buffers: Uint8Array[]) {
  const arr = new BigUint64Array(buffers.length + 1);
  for (let i = 0; i < buffers.length; i++) arr[i] = BigInt(ptr(buffers[i]));
  arr[buffers.length] = 0n;
  return arr;
}

/** Replace the current Bun CLI process in-place with the native Blood binary (single worker). */
export async function execBlood(root: string, port: number): Promise<never | void> {
  const host = await resolveBloodHost(Bun.env.HOST ?? "127.0.0.1");
  const indexPath = await prepareBloodIndex(root);
  const binary = await resolveBloodBinary(root);
  const listenPort = port || freePort(host);
  const url = `http://${host}:${listenPort}/`;

  const libName =
    process.platform === "darwin"
      ? "libSystem.B.dylib"
      : process.platform === "linux"
        ? "libc.so.6"
        : null;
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
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) envMap[k] = v;
  }
  envMap.HOST = host;
  envMap.PORT = String(listenPort);
  envMap.BLOODJET_INDEX = indexPath;
  envMap.BLOODJET_REUSEPORT = "0";

  const binBuf = encodeCStr(binary);
  const rootBuf = encodeCStr(root);
  const argvBufs = [binBuf];
  const envBufs = Object.entries(envMap).map(([k, v]) => encodeCStr(`${k}=${v}`));
  const argvPtrs = buildPtrArray(argvBufs);
  const envPtrs = buildPtrArray(envBufs);

  console.log(`Bloodjet start (blood)  ${url}`);
  if (libc.symbols.chdir(ptr(rootBuf)) !== 0) return;
  // On success execve never returns; this process becomes bloodjet-static directly.
  libc.symbols.execve(ptr(binBuf), ptr(argvPtrs), ptr(envPtrs));
  // Keep buffers rooted past the call in case execve fails and falls back.
  void binBuf;
  void rootBuf;
  void argvBufs;
  void envBufs;
  void argvPtrs;
  void envPtrs;
}
