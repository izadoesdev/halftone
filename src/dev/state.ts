import type { ObservabilityRuntime } from "../batteries/observability";
import { secretGuard } from "../core/internal";
import { formatDevError } from "./errors";
import type { DevCacheEvent, DevErrorEntry, DevMcpState, DevRequestLog, LastDevPage } from "./mcp";
import type { Snapshot } from "./snapshot";

export interface DevState {
  readonly mcp: DevMcpState;
  readonly recentRequests: DevRequestLog[];
  readonly panelHidden: boolean;
  readonly runtimeErrorCount: number;
  setPort(port: number): void;
  clearBuildError(buildId?: string): void;
  log(error: unknown, kind?: "build" | "runtime"): string;
  recordBrowserError(message: string): void;
  recordRequest(method: string, path: string, status: number, durationMs: number, contentType: string): void;
  recordPage(path: string, response: Response, cacheEvents: DevCacheEvent[], runtimeErrorStart: number): void;
}

export function createDevState(
  root: string,
  initialPort: number,
  loadSnapshot: (complete: boolean, priority?: ReadonlySet<string>) => Promise<Snapshot>,
  getObs: () => ObservabilityRuntime | undefined,
): DevState {
  let boundPort = initialPort;
  let lastBuildError: DevErrorEntry | null = null;
  let logged = "";
  let loggedBuild = "";
  let panelHidden = false;
  const runtimeErrors: DevErrorEntry[] = [];
  const recentRequests: DevRequestLog[] = [];
  const lastPages = new Map<string, LastDevPage>();

  const recordError = (kind: "build" | "runtime", error: unknown) => {
    const rawMsg = formatDevError(error, root);
    const message = secretGuard()?.redact(rawMsg) ?? rawMsg;
    const match = message.match(/(?:at\s+.*?\(?|^\s*)((?:[A-Za-z]:)?[^\s():]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?/m);
    const entry: DevErrorEntry = {
      kind,
      ts: new Date().toISOString(),
      message,
      file: match?.[1],
      line: match ? Number(match[2]) : undefined,
      column: match?.[3] ? Number(match[3]) : undefined,
      ...getObs()?.devErrMeta(error),
    };
    if (kind === "build") lastBuildError = entry;
    else if (runtimeErrors.push(entry) > 25) runtimeErrors.shift();
    return message;
  };

  const log = (error: unknown, kind: "build" | "runtime" = "build") => {
    const message = recordError(kind, error);
    if (message !== logged) console.error(message);
    logged = message;
    return message;
  };

  const mcp: DevMcpState = {
    root,
    get port() {
      return boundPort;
    },
    getSnapshot: (complete = true, priority?: ReadonlySet<string>) =>
      loadSnapshot(complete, priority).then(
        (snap) => {
          lastBuildError = null;
          return snap;
        },
        (error) => {
          recordError("build", error);
          return null;
        },
      ),
    getBuildError: () => lastBuildError,
    getRuntimeErrors: () => [...runtimeErrors],
    getRecentRequests: () => [...recentRequests],
    lastPages,
    hidePanel: () => {
      panelHidden = true;
    },
  };

  return {
    mcp,
    recentRequests,
    get panelHidden() {
      return panelHidden;
    },
    get runtimeErrorCount() {
      return runtimeErrors.length;
    },
    setPort(port: number) {
      boundPort = port;
    },
    clearBuildError(buildId?: string) {
      lastBuildError = null;
      if (buildId && buildId !== loggedBuild) {
        logged = "";
        loggedBuild = buildId;
      }
    },
    log,
    recordBrowserError(message: string) {
      const text = "[browser] " + message.slice(0, 800);
      if (runtimeErrors.push({ kind: "runtime", ts: new Date().toISOString(), message: text }) > 25) {
        runtimeErrors.shift();
      }
      if (text !== logged) {
        console.error(text);
        logged = text;
      }
    },
    recordRequest(method, path, status, durationMs, contentType) {
      if (
        recentRequests.push({
          ts: new Date().toISOString(),
          method,
          path,
          status,
          durationMs: Number(durationMs.toFixed(2)),
          contentType,
        }) > 50
      ) {
        recentRequests.shift();
      }
    },
    recordPage(path, response, cacheEvents, runtimeErrorStart) {
      lastPages.delete(path);
      lastPages.set(path, {
        s: response.status,
        raw: response.clone().arrayBuffer(),
        enc: response.headers.get("content-encoding"),
        ev: cacheEvents,
        err: response.status >= 500 ? (runtimeErrors[runtimeErrorStart] ?? lastBuildError) : null,
      });
      if (lastPages.size > 50) lastPages.delete(lastPages.keys().next().value!);
    },
  };
}
