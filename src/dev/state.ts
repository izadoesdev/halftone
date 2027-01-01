import type { ObservabilityRuntime } from "../batteries/observability";
import { showOwnFiles } from "../core/constants";
import { logError } from "../core/log-error";
import { fromElsewhere } from "../core/elsewhere";
import { version } from "../../package.json";
import type { DevErrorReport, DevProblem } from "../core/dev-error";
import { describeDevError, printDevProblem } from "../core/site-errors";
import type { DevCacheEvent, DevErrorEntry, DevMcpState, DevRequestLog, LastDevPage } from "./mcp";
import type { Snapshot } from "./snapshot";

/** The code around a mistake is for this computer only. The page can be open on another one. */
export type LoggedError = { here: DevErrorReport; elsewhere: DevErrorReport };

export interface DevState {
  readonly mcp: DevMcpState;
  readonly panelHidden: boolean;
  readonly runtimeErrorCount: number;
  setPort(port: number): void;
  clearBuildError(buildId?: string): void;
  log(error: unknown, kind?: "build" | "runtime"): LoggedError;
  recordBrowserError(message: string): void;
  recordRequest(entry: DevRequestLog): void;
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

  const recordRuntimeError = (entry: DevErrorEntry) => {
    if (!fromElsewhere.getStore() && runtimeErrors.push(entry) > 25) runtimeErrors.shift();
  };

  const recordError = (kind: "build" | "runtime", error: unknown): LoggedError => {
    const problems = describeDevError(error, root, kind);
    const reportOf = (shown: DevProblem[]): DevErrorReport => ({
      ...shown[0]!,
      kind,
      text: shown.map(printDevProblem).join("\n\n"),
      versions: `Bloodjet ${version}, Bun ${Bun.version}`,
    });
    const here = reportOf(problems);
    const { files, source, fix } = here;
    const meta = getObs()?.devErrMeta(error);
    const entry: DevErrorEntry = {
      kind,
      ts: new Date().toISOString(),
      message: here.text,
      file: files[0],
      line: source?.line,
      column: source?.column,
      ...(fix && { fix }),
      ...meta,
    };
    if (kind === "build") lastBuildError = entry;
    else recordRuntimeError(entry);
    return { here, elsewhere: reportOf(problems.map(({ source, ...rest }) => rest)) };
  };

  const logOnce = (text: string) => {
    if (fromElsewhere.getStore()) return logError(text);
    if (text !== logged) logError(text);
    logged = text;
  };

  const log = (error: unknown, kind: "build" | "runtime" = "build") => {
    const report = recordError(kind, error);
    const { text } = report.here;
    if (kind === "runtime") logOnce(text);
    // The code of the site is this computer's own, whoever asks for a page of it.
    else fromElsewhere.exit(() => logOnce(text));
    return report;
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
    recordBrowserError(message) {
      const text = "[browser] " + showOwnFiles(message).slice(0, 800);
      recordRuntimeError({ kind: "runtime", ts: new Date().toISOString(), message: text });
      logOnce(text);
    },
    recordRequest(entry) {
      if (!fromElsewhere.getStore() && recentRequests.push(entry) > 50) recentRequests.shift();
    },
    recordPage(path, response, cacheEvents, runtimeErrorStart) {
      if (fromElsewhere.getStore()) return;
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
