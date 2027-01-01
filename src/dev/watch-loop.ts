import { watch, type FSWatcher } from "node:fs";
import { fromElsewhere, runAsArrived } from "../core/elsewhere";
import { resolve } from "../core/paths";
import { sanitizeTerminalLine, writeOut } from "../core/terminal";
import type { RealtimeServer } from "../index";
import { resolvePushableHtml } from "./push-html";
import type { devSite } from "./site";
import type { Snapshot } from "./snapshot";
import type { DevState } from "./state";

/** What an open page is told. The code in an error stays on this computer. */
type Message = { here: string; elsewhere: string };

/** Marks the socket of a page's reload script: whether it is a page of this server, open on this computer. */
export type ReloadSocketData = { isHere: boolean };

export function createWatchLoop(root: string, site: ReturnType<typeof devSite>, state: DevState, logBuilds: boolean) {
  let server: Bun.Server<unknown> | undefined;
  let checking = false;
  let recheck = false;
  let status: Message = { here: "", elsewhere: "" };
  let isWatching = false;
  let pollTimer: Timer | undefined;
  let bgTimer: Timer | undefined;
  let watcher: FSWatcher | undefined;
  const extraWatchers = new Map<string, FSWatcher>();
  let activeRealtime: RealtimeServer | undefined;
  const devSockets = new Set<Bun.ServerWebSocket<unknown>>();
  const tabPaths = new Map<unknown, string>();

  const send = (socket: Bun.ServerWebSocket<unknown>, { here, elsewhere }: Message) =>
    socket.send((socket.data as ReloadSocketData).isHere ? here : elsewhere);

  const errorMessage = (error: unknown): Message => {
    const { here, elsewhere } = state.log(error);
    return { here: JSON.stringify({ error: here }), elsewhere: JSON.stringify({ error: elsewhere }) };
  };

  const activeTabs = () => (tabPaths.size ? new Set(tabPaths.values()) : undefined);

  const runBackground = (buildId: string, complete?: () => Promise<boolean>) => {
    if (!complete) return;
    clearTimeout(bgTimer);
    bgTimer = setTimeout(
      () => {
        // A report of an edit ends the work at hand, also one that turns out to change nothing. Then it starts again.
        const isDone = complete().then((done) => done || complete());
        void isDone.catch((error) => {
          if (site.build() === buildId || !site.build()) {
            const message = errorMessage(error);
            if (message.here === status.here) return;
            status = message;
            for (const socket of devSockets) send(socket, message);
          }
        });
      },
      activeTabs()?.size ? 60 : 180,
    );
  };

  async function broadcastBuild(snapshot: Snapshot | undefined, fallbackMessage: Message) {
    if (
      !snapshot ||
      snapshot.htmlStale ||
      snapshot.css?.length ||
      snapshot.hmr?.length ||
      !tabPaths.size ||
      !devSockets.size
    ) {
      for (const socket of devSockets) send(socket, fallbackMessage);
      return;
    }
    const htmlByKey = new Map<string, string>();
    for (const socket of devSockets) {
      if (socket.readyState !== 1) continue;
      const tabPath = tabPaths.get(socket);
      const pushable = resolvePushableHtml(snapshot, tabPath);
      if (!pushable) {
        send(socket, fallbackMessage);
        continue;
      }
      let html = htmlByKey.get(pushable.key);
      if (html === undefined) {
        html = await pushable.blob.text();
        htmlByKey.set(pushable.key, html);
      }
      socket.send(JSON.stringify({ id: snapshot.id, pub: snapshot.pub, path: tabPath, html }));
    }
  }

  async function check() {
    if (checking) {
      recheck = true;
      return;
    }
    checking = true;
    try {
      do {
        recheck = false;
        let bg: { id: string; complete: () => Promise<boolean> } | undefined;
        let builtSnapshot: Snapshot | undefined;
        const next = await site.check(activeTabs()).then((snapshot): Message => {
          builtSnapshot = snapshot;
          const { id, from, pub, css, hmr, complete } = snapshot;
          state.clearBuildError(id);
          if (complete) bg = { id, complete };
          const isWholePage = !css?.length && !hmr?.length;
          const update = JSON.stringify(
            isWholePage
              ? { id, pub }
              : { id, from, pub, ...(css?.length ? { css } : {}), ...(hmr?.length ? { hmr } : {}) },
          );
          return { here: update, elsewhere: update };
        }, errorMessage);
        if (next.here !== status.here) {
          status = next;
          await broadcastBuild(builtSnapshot, next);
        }
        syncExtraWatchers();
        if (bg) runBackground(bg.id, bg.complete);
      } while (recheck);
    } finally {
      checking = false;
    }
  }

  /** Looks at every file once a second, for edits the system doesn't report. */
  const poll = () => {
    if (isWatching) pollTimer ??= setInterval(check, 1000);
  };

  const watchDir = (dir: string, onEvent: (name: string | null) => void): FSWatcher | undefined => {
    try {
      return watch(dir, { recursive: true }, (_, name) => onEvent(name)).on("error", poll);
    } catch {
      poll();
      return undefined;
    }
  };

  const syncExtraWatchers = () => {
    if (!isWatching) return;
    if (site.hasSilentFiles()) poll();
    const wanted = site.watchDirs();
    for (const [dir, w] of extraWatchers) {
      if (!wanted.has(dir)) {
        w.close();
        extraWatchers.delete(dir);
      }
    }
    for (const dir of wanted) {
      if (extraWatchers.has(dir)) continue;
      const extraWatcher = watchDir(dir, (name) => {
        if (name && site.touch(resolve(dir, name))) void check();
      });
      if (extraWatcher) extraWatchers.set(dir, extraWatcher);
    }
  };

  const startWatching = () => {
    isWatching = true;
    watcher ??= watchDir(root, (name) => {
      if (name) {
        if (site.isIgnored(name)) return;
        site.touch(name);
      }
      void check();
    });
    syncExtraWatchers();
  };

  const stopWatching = () => {
    clearTimeout(bgTimer);
    bgTimer = undefined;
    isWatching = false;
    clearInterval(pollTimer);
    pollTimer = undefined;
    watcher?.close();
    watcher = undefined;
    for (const w of extraWatchers.values()) w.close();
    extraWatchers.clear();
  };

  /** Only `open` runs inside the request. */
  const openedElsewhere = new WeakSet<object>();
  const asOpened = (ws: object, fn: () => void | Promise<void>) => runAsArrived(openedElsewhere.has(ws), fn);

  const websocket: Bun.WebSocketHandler<unknown> = {
    open(ws) {
      if (fromElsewhere.getStore()) openedElsewhere.add(ws);
      if (activeRealtime?.owns?.(ws)) return activeRealtime.websocket.open?.(ws);
      devSockets.add(ws);
      if (status.here) send(ws, status);
      startWatching();
      void check();
    },
    message(ws, raw) {
      if (activeRealtime?.owns?.(ws)) return asOpened(ws, () => activeRealtime!.websocket.message?.(ws, raw));
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        // Ignore malformed non-JSON messages from browser clients.
        return;
      }
      const { isHere } = ws.data as ReloadSocketData;
      if (typeof parsed?.path === "string" && parsed.path.startsWith("/")) {
        tabPaths.set(ws, parsed.path);
      } else if (typeof parsed?.reloadReason === "string" && parsed.reloadReason.trim()) {
        if (logBuilds && isHere) writeOut(`  reloaded (${sanitizeTerminalLine(parsed.reloadReason).slice(0, 200)})`);
      } else if (typeof parsed?.clientError === "string" && parsed.clientError.trim()) {
        const { clientError } = parsed;
        if (isHere) state.recordBrowserError(clientError);
        else fromElsewhere.run(true, () => state.recordBrowserError(clientError));
      }
    },
    close(ws, code, reason) {
      if (!devSockets.delete(ws)) {
        if (activeRealtime?.owns?.(ws)) return asOpened(ws, () => activeRealtime!.websocket.close?.(ws, code, reason));
        return;
      }
      tabPaths.delete(ws);
      if (devSockets.size) return;
      stopWatching();
      status = { here: "", elsewhere: "" };
    },
    drain(ws) {
      if (activeRealtime?.owns?.(ws)) return asOpened(ws, () => activeRealtime!.websocket.drain?.(ws));
    },
    ping(ws, data) {
      if (activeRealtime?.owns?.(ws)) return asOpened(ws, () => activeRealtime!.websocket.ping?.(ws, data));
    },
    pong(ws, data) {
      if (activeRealtime?.owns?.(ws)) return asOpened(ws, () => activeRealtime!.websocket.pong?.(ws, data));
    },
  };

  return {
    activeTabs,
    runBackground,
    websocket,
    syncRealtime(next?: RealtimeServer) {
      if (next === activeRealtime || !server) return;
      activeRealtime?.detach?.(server);
      activeRealtime = next;
      activeRealtime?.attach(server);
    },
    attach(srv: Bun.Server<unknown>) {
      server = srv;
    },
    stop() {
      stopWatching();
      if (server) activeRealtime?.detach?.(server);
      activeRealtime = undefined;
    },
  };
}
