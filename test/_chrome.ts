import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSafe } from "./_platform";

export const CHROME_FLAGS = [
  "--headless=new",
  "--no-sandbox",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-dev-shm-usage",
  "--password-store=basic",
  "--use-mock-keychain",
] as const;

export function findChrome(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    Bun.which("chromium"),
    Bun.which("chromium-browser"),
    Bun.which("google-chrome"),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  return candidates.find((bin): bin is string => Boolean(bin && existsSync(bin)));
}

export interface ChromeInstance {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly port: string;
  readonly httpBase: string;
  readonly wsUrl: string;
  /** The end of what it wrote, which says why a tab crashed. */
  said(): string;
  isAlive(): boolean;
  newTab(context?: string): Promise<{ id: string; webSocketDebuggerUrl: string }>;
  /** Cookies and storage of its own, as another person's browser has them. */
  newContext(): Promise<string>;
  /** With all its tabs. Chrome keeps some processes for each one that is open. */
  closeContext(id: string): Promise<void>;
  /** Comes back once the tab is gone. */
  closeTab(id: string): Promise<void>;
  firstPageWsUrl(): Promise<string>;
  close(): Promise<void>;
}

async function startOnce(bin: string, startupTimeoutMs: number): Promise<ChromeInstance> {
  const userDataDir = mkdtempSync(join(tmpdir(), "bj-chrome-"));
  const env = { ...process.env };
  if (process.platform === "linux") delete env.DBUS_SESSION_BUS_ADDRESS;
  const proc = Bun.spawn(
    [bin, ...CHROME_FLAGS, `--user-data-dir=${userDataDir}`, "--remote-debugging-port=0", "about:blank"],
    { stdout: "ignore", stderr: "pipe", env },
  );
  let isExpectedToExit = false;
  const cleanup = async () => {
    isExpectedToExit = true;
    try {
      proc.kill();
    } catch {}
    await proc.exited.catch(() => {});
    await rmSafe(userDataDir);
  };

  const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let stderrBuf = "";
  let wsUrl = "";
  let said = "";
  const deadline = Date.now() + startupTimeoutMs;
  const activePortFile = join(userDataDir, "DevToolsActivePort");

  // Drain stderr continuously in the background so Chrome never blocks on a full pipe buffer,
  // and capture DevTools URL from stderr if it arrives before DevToolsActivePort.
  let stderrDone = false;
  void (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const text = dec.decode(chunk.value);
        said = (said + text).slice(-6000);
        if (!wsUrl) {
          stderrBuf += text;
          const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (match) wsUrl = match[1]!;
        }
      }
    } catch {
    } finally {
      stderrDone = true;
    }
  })();

  try {
    while (!wsUrl) {
      if (existsSync(activePortFile)) {
        try {
          const lines = readFileSync(activePortFile, "utf8").trim().split(/\r?\n/);
          if (lines[0] && /^\d+$/.test(lines[0]) && lines[1]?.startsWith("/")) {
            wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
            break;
          }
        } catch {}
      }
      if (proc.exitCode !== null && stderrDone) {
        throw new Error(`Chrome exited before DevTools was ready (code ${proc.exitCode}).\nStderr:\n${stderrBuf}`);
      }
      if (Date.now() >= deadline) {
        throw new Error(`Chrome did not emit DevTools URL within ${startupTimeoutMs}ms.\nStderr:\n${stderrBuf}`);
      }
      await Bun.sleep(40);
    }

    const port = new URL(wsUrl).port;
    const httpBase = `http://127.0.0.1:${port}`;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      try {
        const res = await fetch(`${httpBase}/json/version`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {}
      await Bun.sleep(40);
    }
    if (!ready) {
      throw new Error(
        `Chrome DevTools HTTP endpoint ${httpBase}/json/version never became ready.\nStderr:\n${stderrBuf}`,
      );
    }

    // Nothing answers a test whose Chrome crashed. An error nobody catches ends the test that runs now.
    void proc.exited.then(() => {
      if (!isExpectedToExit) throw new Error(`Chrome died during the test (${proc.signalCode ?? proc.exitCode})`);
    });

    /** One question to the browser itself, on a connection of its own. */
    const ask = async (method: string, params = {}): Promise<Record<string, string>> => {
      const socket = new WebSocket(wsUrl);
      const answer = Promise.withResolvers<Record<string, string>>();
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
      socket.onerror = answer.reject;
      socket.onmessage = ({ data }) => {
        const { id, result, error } = JSON.parse(String(data));
        if (id !== 1) return;
        if (error) answer.reject(new Error(error.message));
        else answer.resolve(result);
        // Chrome ends a context with the connection that made it, so this one stays.
        if (method !== "Target.createBrowserContext") socket.close();
      };
      return answered(answer.promise, method);
    };

    /** Chrome goes on with a tab that is stuck once something connects to it. */
    const wake = async (id: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/page/${id}`);
      const { promise, resolve } = Promise.withResolvers<unknown>();
      socket.onopen = () =>
        socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1" } }));
      socket.onmessage = socket.onerror = resolve;
      await Promise.race([promise, Bun.sleep(1000)]);
      socket.close();
    };

    const closeTab = async (id: string) => {
      // Chrome says that it closes a tab, and then doesn't when the page begins a load of its own in that moment.
      // Such a tab stays for ever, with and without a page that listens for the end of itself.
      for (let tries = 1; tries <= 200; tries++) {
        const answer = await fetch(`${httpBase}/json/close/${id}`).catch(() => undefined);
        await answer?.text();
        if (!answer || answer.status === 404) return;
        if (tries % 40 === 0) await wake(id);
        await Bun.sleep(50);
      }
      throw new Error(`Chrome didn't close the tab\n${said}`);
    };

    return {
      proc,
      port,
      httpBase,
      wsUrl,
      said: () => said,
      isAlive: () => proc.exitCode === null,
      newContext: async () => (await ask("Target.createBrowserContext")).browserContextId!,
      async closeContext(browserContextId) {
        // First the tabs, because Chrome never answers when one of them begins a load in that moment.
        const { targetInfos } = (await ask("Target.getTargets")) as unknown as {
          targetInfos: { targetId: string; type: string; browserContextId?: string }[];
        };
        const tabs = targetInfos.filter((it) => it.type === "page" && it.browserContextId === browserContextId);
        await Promise.all(tabs.map(({ targetId }) => closeTab(targetId)));
        await ask("Target.disposeBrowserContext", { browserContextId });
      },
      async newTab(context) {
        if (context) {
          const { targetId } = await ask("Target.createTarget", { url: "about:blank", browserContextId: context });
          return { id: targetId!, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${targetId}` };
        }
        return (await (await fetch(`${httpBase}/json/new?about:blank`, { method: "PUT" })).json()) as {
          id: string;
          webSocketDebuggerUrl: string;
        };
      },
      closeTab,
      async firstPageWsUrl() {
        for (let i = 0; i < 60; i++) {
          try {
            const list = (await (await fetch(`${httpBase}/json/list`)).json()) as {
              type?: string;
              webSocketDebuggerUrl?: string;
            }[];
            const url = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
            if (url) return url;
          } catch {}
          await Bun.sleep(50);
        }
        throw new Error(`Chrome did not expose a page target on ${httpBase}/json/list`);
      },
      close: cleanup,
    };
  } catch (err) {
    try {
      reader.cancel().catch(() => {});
    } catch {}
    await cleanup();
    throw err;
  }
}

/**
 * Launch headless Chrome/Chromium with uniform CI-safe flags and a real DevTools readiness check.
 * If Chrome itself fails to come up on the first attempt, prints its stderr and retries launch once
 * (never retries any test body).
 */
export async function launchChrome(opts?: { bin?: string; startupTimeoutMs?: number }): Promise<ChromeInstance> {
  const bin = opts?.bin ?? findChrome();
  if (!bin) throw new Error("Could not find Chrome/Chromium binary");
  const startupTimeoutMs = opts?.startupTimeoutMs ?? 30_000;
  try {
    return await startOnce(bin, startupTimeoutMs);
  } catch (firstErr) {
    console.error(`[test/_chrome] First Chrome launch failed, retrying launch once:\n${(firstErr as Error).message}`);
    return await startOnce(bin, startupTimeoutMs);
  }
}

/** Chrome sometimes never answers. Then the test says what it asked, instead of waiting until its own time is up. */
export const answered = <T>(reply: Promise<T>, what: string, seconds = 20): Promise<T> => {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => late.reject(new Error(`Chrome gave no answer in ${seconds} s: ${what}`)),
    seconds * 1000,
  );
  return Promise.race([reply, late.promise]).finally(() => clearTimeout(timer));
};

/** A new tab with the three things most tests need: open an address, run code in the page, wait for a condition. */
export async function openPage(chrome: ChromeInstance, context?: string) {
  const { id: target, webSocketDebuggerUrl } = await chrome.newTab(context);
  const socket = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let lastId = 0;
  const waiting = new Map<number, PromiseWithResolvers<Record<string, unknown>> & { what: string; since: number }>();
  /** The last things that happened to the tab. */
  const events: string[] = [];
  const note = (what: string, more: { reason?: string; url?: string; frame?: { url: string } } = {}) => {
    const { reason = "", url = more.frame?.url ?? "" } = more;
    events.push(`${new Date().toISOString()} ${what} ${reason} ${url}`.trim());
    if (events.length > 15) events.shift();
  };
  const dialogs: { type: string; message: string; url: string }[] = [];
  let isCrashed = false;
  socket.onmessage = (event) => {
    const { id, method, params, result, error } = JSON.parse(String(event.data));
    if (method === "Page.javascriptDialogOpening") {
      dialogs.push({ type: params.type, message: params.message, url: params.url });
      // An open dialog stops the page, so the test would wait for ever. The page may have closed it by itself already.
      void send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    }
    if (/^(Inspector|Page)/.test(method) && !/lifecycle|Frame(Resized|Attached|Detached)/i.test(method))
      note(method, params);
    if (method === "Inspector.targetCrashed") {
      isCrashed = true;
      for (const reply of waiting.values()) reply.reject(new Error("The tab crashed"));
      waiting.clear();
    }
    if (error) waiting.get(id)?.reject(new Error(error.message));
    else waiting.get(id)?.resolve(result);
    waiting.delete(id);
  };
  const send = (method: string, params: Record<string, unknown> = {}) => {
    if (isCrashed) return Promise.reject(new Error("The tab crashed"));
    const reply = Promise.withResolvers<Record<string, unknown>>();
    const what = `${method} ${params.expression ?? params.url ?? ""}`.trim().slice(0, 200);
    waiting.set(++lastId, { ...reply, what, since: Date.now() });
    socket.send(JSON.stringify({ id: lastId, method, params }));
    return answered(reply.promise, what);
  };
  socket.onclose = ({ code }) => note(`the connection closed (${code})`);
  await send("Page.enable");
  // Chrome slows the timers of a tab nobody looks at.
  await send("Page.bringToFront");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const run = async <T>(expression: string): Promise<T> => {
    const reply = (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
      result: { value: T };
      exceptionDetails?: { exception?: { description?: string }; text: string };
    };
    const failure = reply.exceptionDetails;
    if (failure) throw new Error(failure.exception?.description ?? failure.text);
    return reply.result.value;
  };
  const mouse = async (selector: string, ...types: string[]) => {
    const [x, y] = await run<number[]>(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(
      document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
    for (const type of types) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  return {
    run,
    /** Real input, unlike `element.click()`. What a browser does by itself, such as fetching ahead, takes nothing else. */
    pointAt: (selector: string) => mouse(selector, "mouseMoved"),
    click: (selector: string) => mouse(selector, "mouseMoved", "mousePressed", "mouseReleased"),
    /** For code that leaves the page: Chrome answers with an error when the page goes away before the code has ended. */
    runSoon: (code: string) => run(`void setTimeout(() => { ${code} })`),
    /** Runs the code in every document from now on, before anything of the page. */
    runFirst: (source: string) => send("Page.addScriptToEvaluateOnNewDocument", { source }),
    /** Every dialog the page opened, with the address of the frame it came from. */
    dialogs,
    open: (url: string) => send("Page.navigate", { url }),
    /** A cookie of an address, also one that no script can read. */
    async cookie(url: string, name: string) {
      const { cookies } = (await send("Network.getCookies", { urls: [url] })) as {
        cookies: { name: string; value: string }[];
      };
      return cookies.find((cookie) => cookie.name === name)?.value;
    },
    /**
     * Where the tab is, for a test that gets no further. It asks on a connection of its own, and says so when the page
     * answers nothing there either.
     */
    async report(look: string): Promise<string> {
      const unanswered = [...waiting.values()].map(({ what, since }) => `${new Date(since).toISOString()} ${what}`);
      const ask = async (method: string, params = {}) => {
        const own = new WebSocket(webSocketDebuggerUrl);
        const reply = Promise.withResolvers<string>();
        own.onopen = () => own.send(JSON.stringify({ id: 1, method, params }));
        own.onmessage = ({ data }) => {
          const { id, result, error } = JSON.parse(String(data));
          if (id === 1) reply.resolve(JSON.stringify(result ?? error));
        };
        own.onerror = own.onclose = () => reply.resolve("no connection");
        const answer = await Promise.race([reply.promise, Bun.sleep(3000).then(() => "no answer")]);
        own.close();
        return answer;
      };
      const [history, page] = await Promise.all([
        ask("Page.getNavigationHistory"),
        ask("Runtime.evaluate", { expression: look, returnByValue: true }),
      ]);
      return JSON.stringify({ target, unanswered, events, history, page }, null, 2);
    },
    turnOffScripts: () => send("Emulation.setScriptExecutionDisabled", { value: true }),
    async blockRequests(blocked: boolean | string[]) {
      await send("Network.enable");
      await send("Network.setBlockedURLs", { urls: blocked === true ? ["*"] : blocked || [] });
    },
    async waitFor(condition: string, seconds = 10) {
      for (let attempt = 0; attempt < seconds * 25; attempt++) {
        // The page may be between two documents. Of a question to the one that goes, Chrome sometimes says nothing at all.
        if (await answered(run<boolean>(`Boolean(${condition})`), condition, 3).catch(() => false)) return;
        if (isCrashed) throw new Error(`The tab crashed before this became true: ${condition}`);
        await Bun.sleep(40);
      }
      throw new Error(`Never became true: ${condition}`);
    },
    [Symbol.dispose]: () => socket.close(),
  };
}
