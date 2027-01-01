import { logError } from "../core/log-error";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { chmodSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "../core/paths";
import { serverLine, writeOut, writeStyled } from "../core/terminal";
import { getShutdown } from "../server/shutdown";
import { checkPortAvailable, parseWorkerCount, supervise } from "../server/workers";
import { BloodUnavailableError, bloodVersion, resolveBloodBinary } from "./compiler";
import { buildBloodTable } from "./table";

const INTERNAL_PEER_HEADER = "x-bloodjet-peer";
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const LIBC_SIG = {
  chdir: { args: [FFIType.ptr], returns: FFIType.i32 },
  execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
} as const;
const enc = new TextEncoder();

export type BloodServer = {
  url: URL;
  workers: number;
  beginDrain(): void;
  stop(force?: boolean): Promise<void>;
  [Symbol.dispose](): void;
};

type BootedBlood = {
  host: string;
  tablePath: string;
  hybrid: boolean;
  binary: string;
  listenPort: number;
  explicitPort: boolean;
  url: URL;
};

function freePort(hostname: string): number {
  const probe = Bun.serve({ hostname, port: 0, fetch: () => new Response() });
  const port = probe.port!;
  void probe.stop(true);
  return port;
}

async function resolveBloodHost(raw: string): Promise<string> {
  const host = raw.trim();
  if (host === "localhost") return "127.0.0.1";
  if (IPV4_RE.test(host)) return host;
  if (host.includes(":"))
    throw new BloodUnavailableError(
      `--engine blood only supports IPv4 HOST addresses (got "${host}"). Omit --engine blood to use the default Bun engine for IPv6.`,
    );
  try {
    const match = (await Bun.dns.lookup(host, { family: 4 })).find((r) => IPV4_RE.test(r.address));
    if (match) return match.address;
  } catch {}
  throw new Error(
    `--engine blood could not resolve HOST "${host}" to an IPv4 address. Pass an IPv4 HOST or use the default Bun engine.`,
  );
}

async function bootBlood(root: string, port: number): Promise<BootedBlood> {
  const host = await resolveBloodHost(Bun.env.HOST ?? "127.0.0.1");
  // Report a taken port once up front, before building tables or compiling Blood.
  if (port > 0) await checkPortAvailable(host, port);
  const [{ tablePath, hybrid }, binary] = await Promise.all([
    buildBloodTable(root),
    resolveBloodBinary(root, {
      onCompile: () => writeOut(`Compiling Blood ${bloodVersion} native engine (cached for future starts)...`),
    }),
  ]);
  const listenPort = port || freePort(host);
  return {
    host,
    tablePath,
    hybrid,
    binary,
    listenPort,
    explicitPort: port > 0,
    url: new URL(`http://${host}:${listenPort}/`),
  };
}

async function startBloodFromBoot(
  root: string,
  booted: BootedBlood,
  workersSetting?: string,
  onFatalExit?: () => void,
): Promise<BloodServer> {
  const { host, tablePath, hybrid, binary, listenPort, explicitPort, url } = booted;
  const count = workersSetting ? parseWorkerCount(workersSetting) : 1;

  let upstreamServer: Bun.Server<unknown> | undefined;
  let sockDir: string | undefined;
  let upstreamAddr = "";
  const stopUpstream = async (force: boolean) => {
    const srv = upstreamServer;
    upstreamServer = undefined;
    if (srv) await srv.stop(force);
    const dir = sockDir;
    sockDir = undefined;
    if (dir) await rm(dir, { recursive: true, force: true });
  };
  if (hybrid) {
    const { start } = await import("../server/serve");
    sockDir = mkdtempSync(join(tmpdir(), "bj-blood-"));
    chmodSync(sockDir, 0o700);
    const sockPath = join(sockDir, "up.sock");
    try {
      upstreamServer = await start(root, 0, false, { unix: sockPath, internalPeerHeader: INTERNAL_PEER_HEADER });
      chmodSync(sockPath, 0o600);
      upstreamAddr = `unix:${sockPath}`;
    } catch (err) {
      await stopUpstream(true);
      throw err;
    }
  }

  const beginDrain = () => {
    if (upstreamServer) getShutdown(upstreamServer)?.beginDrain();
  };

  let group: Awaited<ReturnType<typeof supervise>>;
  try {
    group = await supervise({
      total: count,
      host,
      port: explicitPort ? listenPort : 0,
      onDrain: hybrid ? beginDrain : undefined,
      onStop: stopUpstream,
      handlesSignals: onFatalExit !== undefined,
      onFatal: onFatalExit
        ? (error) => {
            logError(error instanceof Error ? error.message : error);
            void group?.stop(true).finally(onFatalExit);
          }
        : undefined,
      launch(onExit) {
        let exited = false;
        let stderrText = "";
        const child = Bun.spawn([binary], {
          cwd: root,
          env: {
            ...process.env,
            HOST: host,
            PORT: String(listenPort),
            BLOODJET_INDEX: tablePath,
            BLOODJET_REUSEPORT: count > 1 ? "1" : "0",
            BLOODJET_WATCH_PARENT: "1",
            // This process waits itself before it stops Blood.
            ...(upstreamAddr ? { BLOODJET_UPSTREAM: upstreamAddr, SHUTDOWN_DRAIN_DELAY_MS: "0" } : {}),
          },
          // Keep stdin pipe open so the kernel closes it on parent SIGKILL and Blood exits immediately.
          stdio: ["pipe", "inherit", "pipe"],
          onExit(_proc, code) {
            exited = true;
            onExit(code);
          },
        });
        const stderrDone = new Response(child.stderr).text().then((t) => {
          stderrText = t.trim();
        });
        const ready = (async () => {
          for (let attempt = 0; attempt < 500 && !exited; attempt++) {
            try {
              // Whatever it says: a site may answer 503 at "/" on purpose.
              await fetch(url, { method: "HEAD", redirect: "manual" });
              return;
            } catch {}
            await Bun.sleep(5);
          }
          if (exited) await stderrDone;
          throw new Error(`Blood server failed to start${stderrText ? `:\n${stderrText}` : ""}`);
        })();
        return { child, ready };
      },
    });
  } catch (err) {
    await stopUpstream(true);
    throw err;
  }

  return {
    url,
    workers: count,
    beginDrain,
    stop: (force = false) => group.stop(force),
    [Symbol.dispose]() {
      void group.stop(true);
    },
  };
}

export async function startBlood(
  root: string,
  port: number,
  workersSetting?: string,
  onFatalExit?: () => void,
): Promise<BloodServer> {
  return startBloodFromBoot(root, await bootBlood(root, port), workersSetting, onFatalExit);
}

const cstr = (v: string) => enc.encode(v + "\0");
const ptrArr = (bufs: Uint8Array[]) => {
  const arr = new BigUint64Array(bufs.length + 1);
  for (let i = 0; i < bufs.length; i++) arr[i] = BigInt(ptr(bufs[i]));
  return arr;
};

let _execPins: unknown[] | undefined;

export async function execBlood(root: string, port: number): Promise<never | void> {
  const booted = await bootBlood(root, port);
  if (booted.hybrid) {
    const server = await startBloodFromBoot(root, booted, "1", () => process.exit(1));
    writeStyled(serverLine("start (blood)", server.url));
    await new Promise(() => {});
  }
  const { host, tablePath, binary, listenPort, explicitPort, url } = booted;
  if (explicitPort) await checkPortAvailable(host, listenPort);
  const libName =
    process.platform === "darwin" ? "libSystem.B.dylib" : process.platform === "linux" ? "libc.so.6" : null;
  if (!libName) return;
  let libc;
  try {
    libc = dlopen(libName, LIBC_SIG);
  } catch {
    return;
  }

  const envMap: Record<string, string> = {
    HOST: host,
    PORT: String(listenPort),
    BLOODJET_INDEX: tablePath,
    BLOODJET_REUSEPORT: "0",
  };
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !(k in envMap)) envMap[k] = v;

  const origCwd = process.cwd();
  const binBuf = cstr(binary),
    rootBuf = cstr(root),
    argvBufs = [binBuf];
  const envBufs = Object.entries(envMap).map(([k, v]) => cstr(`${k}=${v}`));
  const argvPtrs = ptrArr(argvBufs),
    envPtrs = ptrArr(envBufs);
  _execPins = [binBuf, rootBuf, argvBufs, envBufs, argvPtrs, envPtrs];
  try {
    writeStyled(serverLine("start (blood)", url));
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
