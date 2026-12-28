import { watch, type FSWatcher } from "node:fs";
import type { RealtimeServer } from "../index";
import { resolvePushableHtml } from "./push-html";
import type { devSite } from "./site";
import type { Snapshot } from "./snapshot";
import type { DevState } from "./state";

const CHANNEL = "bloodjet";

export function createWatchLoop(root: string, site: ReturnType<typeof devSite>, state: DevState, logBuilds: boolean) {
  let server: Bun.Server<unknown> | undefined;
  let checking = false;
  let recheck = false;
  let status = "";
  let timer: Timer | undefined;
  let bgTimer: Timer | undefined;
  let watcher: FSWatcher | undefined;
  let activeRealtime: RealtimeServer | undefined;
  const devSockets = new Set<Bun.ServerWebSocket<unknown>>();
  const tabPaths = new Map<unknown, string>();

  const activeTabs = () => (tabPaths.size ? new Set(tabPaths.values()) : undefined);

  const runBackground = (buildId: string, complete?: () => Promise<boolean>) => {
    if (!complete) return;
    clearTimeout(bgTimer);
    bgTimer = setTimeout(
      () => {
        void complete().catch((error) => {
          if (site.build() === buildId || !site.build()) {
            const msg = JSON.stringify({ error: state.log(error) });
            if (msg !== status) server?.publish(CHANNEL, (status = msg));
          }
        });
      },
      activeTabs()?.size ? 60 : 180,
    );
  };

  async function broadcastBuild(snapshot: Snapshot | undefined, fallbackMessage: string) {
    if (
      !snapshot ||
      snapshot.htmlStale ||
      snapshot.css?.length ||
      snapshot.hmr?.length ||
      !tabPaths.size ||
      !devSockets.size
    ) {
      server?.publish(CHANNEL, fallbackMessage);
      return;
    }
    const htmlByKey = new Map<string, string>();
    for (const socket of devSockets) {
      if (socket.readyState !== 1) continue;
      const tabPath = tabPaths.get(socket);
      const pushable = resolvePushableHtml(snapshot, tabPath);
      if (!pushable) {
        socket.send(fallbackMessage);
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
        const next = JSON.stringify(
          await site.check(activeTabs()).then(
            (snapshot) => {
              builtSnapshot = snapshot;
              const { id, pub, css, hmr, complete } = snapshot;
              state.clearBuildError(id);
              if (complete) bg = { id, complete };
              return { id, pub, ...(css?.length ? { css } : {}), ...(hmr?.length ? { hmr } : {}) };
            },
            (error) => ({ error: state.log(error) }),
          ),
        );
        if (next !== status) {
          status = next;
          await broadcastBuild(builtSnapshot, next);
        }
        if (bg) runBackground(bg.id, bg.complete);
        setTimeout(() => {
          if (watcher && site.sweep()) void check();
        }, 25);
      } while (recheck);
    } finally {
      checking = false;
    }
  }

  const startWatching = () => {
    timer ??= setInterval(check, 1000);
    if (watcher) return;
    try {
      watcher = watch(root, { recursive: true }, (_, name) => {
        if (name) {
          if (site.isIgnored(name)) return;
          site.touch(String(name));
        }
        void check();
      });
      watcher.on("error", () => undefined);
    } catch {
      // Fall back to the 1s poll timer when recursive fs.watch is unavailable on this OS/FS.
    }
  };

  const stopWatching = () => {
    clearTimeout(bgTimer);
    bgTimer = undefined;
    clearInterval(timer);
    timer = undefined;
    watcher?.close();
    watcher = undefined;
  };

  const websocket: Bun.WebSocketHandler<unknown> = {
    open(ws) {
      if (activeRealtime?.owns?.(ws)) return activeRealtime.websocket.open?.(ws);
      devSockets.add(ws);
      ws.subscribe(CHANNEL);
      if (status) ws.send(status);
      startWatching();
      void check();
    },
    message(ws, raw) {
      if (activeRealtime?.owns?.(ws)) return activeRealtime.websocket.message?.(ws, raw);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        // Ignore malformed non-JSON messages from browser clients.
        return;
      }
      if (typeof parsed?.path === "string" && parsed.path.startsWith("/")) {
        tabPaths.set(ws, parsed.path);
      } else if (typeof parsed?.reloadReason === "string" && parsed.reloadReason.trim()) {
        if (logBuilds) console.log(`  reloaded (${parsed.reloadReason.slice(0, 200)})`);
      } else if (typeof parsed?.clientError === "string" && parsed.clientError.trim()) {
        state.recordBrowserError(parsed.clientError);
      }
    },
    close(ws, code, reason) {
      devSockets.delete(ws);
      tabPaths.delete(ws);
      if (ws.data !== undefined) {
        if (activeRealtime?.owns?.(ws)) return activeRealtime.websocket.close?.(ws, code, reason);
        return;
      }
      if (server && !server.subscriberCount(CHANNEL)) {
        stopWatching();
        status = "";
      }
    },
    drain(ws) {
      if (activeRealtime?.owns?.(ws)) return activeRealtime.websocket.drain?.(ws);
    },
    ping(ws, data) {
      if (activeRealtime?.owns?.(ws)) return activeRealtime.websocket.ping?.(ws, data);
    },
    pong(ws, data) {
      if (activeRealtime?.owns?.(ws)) return activeRealtime.websocket.pong?.(ws, data);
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
