import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { launchChrome, openPage } from "./_chrome";
import { skipIfNoChromium } from "./_platform";
import { createTempTracker, freePort, waitUntilReady } from "./security/helpers";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const SHORT_WAITS = resolve(import.meta.dir, "security/short-waits.ts");
const { mkTmp, mkProject, cleanup } = createTempTracker();

const SITE = `
  import { formAction } from "bloodjet/forms";
  import { Form } from "bloodjet/navigation";
  export default {
    navigation: true,
    visitor: null, pages: [
      { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
      { path: "/late/", meta: { title: "Late" }, render: async () => (await Bun.sleep(13_000), <main>Late</main>) },
      {
        path: "/ask/",
        meta: { title: "Ask" },
        action: formAction(() => {}),
        render: ({ result }) => (
          <main><Form><textarea name="text" /><button>Send</button></Form><output>{result?.ok && "Saved"}</output></main>
        ),
      },
      {
        path: "/video/",
        meta: { title: "Video" },
        action: formAction(() => {}, { maxBytes: 400 * 1024 * 1024 }),
        render: () => <main><Form encType="multipart/form-data"><input name="file" type="file" /><button>Send</button></Form></main>,
      },
    ],
  };`;
const FILES = {
  "package.json": JSON.stringify({ name: "slow-uploads", type: "module" }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } }),
  "site.tsx": SITE,
  "api/held.ts": `export const GET = () => new Response(String(globalThis.places.reduce((sum, { heldBytes }) => sum + heldBytes, 0)));`,
  // Has the answer after two seconds, and once as many are here as the address says. Reads what was sent only then, or never.
  "api/later/[reads].ts": `import { createUploader, localStorage } from "bloodjet/uploads";
  const secret = "s".repeat(32);
  const storage = localStorage("files", { secret });
  const files = createUploader({ storage, secret, maxBytes: 5_000_000, accept: ["application/octet-stream"] });
  export const POST = async (req, { params }) => {
    const all = Number(new URL(req.url).searchParams.get("all"));
    const crowd = (globalThis.crowd ??= { ...Promise.withResolvers(), size: 0 });
    if (++crowd.size >= all) {
      globalThis.crowd = undefined;
      crowd.resolve();
    }
    await Promise.all([crowd.promise, Bun.sleep(2000)]);
    if (params.reads === "after-its-answer") {
      req.bytes().catch(() => {});
      await Bun.sleep(300);
      return new Response("early");
    }
    if (params.reads === "too-late") return setTimeout(() => req.bytes().catch(() => {}), 200), new Response("early");
    if (params.reads === "sent-back") return new Response(req.body);
    if (params.reads === "slowly-answered") {
      await req.bytes();
      return new Response(new ReadableStream({ pull: async (pieces) => (await Bun.sleep(100), pieces.enqueue(new Uint8Array(1024))) }));
    }
    if (params.reads === "yes") return new Response(String((await req.bytes()).byteLength));
    if (params.reads === "passes-on") return fetch(new URL("/api/size/0", req.url), { method: "POST", body: req.body });
    if (params.reads === "uploads") return new Response(String((await files.upload(req)).size));
    if (params.reads === "file") return new Response(String(await Bun.write("kept-" + crypto.randomUUID(), req)));
    if (params.reads.startsWith("child")) {
      const child = Bun.spawn(["wc", "-c"], { stdin: params.reads === "child" ? req : req.body });
      return new Response((await new Response(child.stdout).text()).trim());
    }
    return new Response("not wanted");
  };`,
  // Waits as long as the second number in the address says, once it has everything.
  "api/size/[wait].ts": `export const POST = async (req, { params }) => {
    const { byteLength } = await req.arrayBuffer();
    await Bun.sleep(Number(params.wait));
    return new Response(String(byteLength));
  };`,
};

const KB = 1024;
/** What a visitor sends in each second. After the list nothing more is sent. Without `bytes` nobody knows how much comes. */
type Upload = { bytes?: number; seconds: number[]; path?: string; head?: string };

/** What the server answers, or "" when the connection ends without that. */
async function upload(port: number, options: Upload): Promise<string> {
  return (await uploadRaw(port, options)).split("\r\n\r\n")[1] ?? "";
}

const openUploads = new Set<Socket>();

function uploadRaw(port: number, { bytes, seconds, path = "/api/size/0", head = "" }: Upload): Promise<string> {
  const { promise, resolve: end } = Promise.withResolvers<string>();
  const socket = connect({ host: "127.0.0.1", port });
  openUploads.add(socket);
  const left = [...seconds];
  let answer = "";
  const sendNext = () => {
    const size = left.shift();
    if (size === undefined || !socket.writable) return;
    if (bytes === undefined) socket.write(`${size.toString(16)}\r\n${"a".repeat(size)}\r\n`);
    else socket.write(Buffer.alloc(size, "a"));
  };
  const length = bytes === undefined ? "Transfer-Encoding: chunked" : `Content-Length: ${bytes}`;
  socket.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${length}\r\n${head}\r\n`);
  const timer = setInterval(sendNext, 1000);
  const stop = () => {
    clearInterval(timer);
    socket.destroy();
    openUploads.delete(socket);
    end(answer);
  };
  socket.on("data", (part) => {
    answer += part.toString();
    stop();
  });
  socket.on("error", stop);
  socket.on("close", stop);
  return promise;
}

/** A line on which the first bytes of a form get through and then nothing more. Everything else passes. */
async function badLine(port: number) {
  const relay = createServer((visitor) => {
    const server = connect({ host: "127.0.0.1", port });
    let isStuck = false;
    visitor.on("data", (part: Buffer) => {
      if (isStuck) return;
      isStuck = part.toString().startsWith("POST ");
      server.write(isStuck ? part.subarray(0, part.indexOf("\r\n\r\n") + 14) : part);
    });
    server.on("data", (part) => visitor.write(part));
    for (const [side, other] of [
      [visitor, server],
      [server, visitor],
    ] as const) {
      side.on("error", () => {});
      side.on("close", () => other.destroy());
    }
  });
  await new Promise<void>((ready) => relay.listen(0, "127.0.0.1", ready));
  return { port: (relay.address() as AddressInfo).port, [Symbol.dispose]: () => void relay.close() };
}

const everySecond = (size: number, seconds: number) => Array.from({ length: seconds }, () => size);

const SETTINGS = {
  env: { ...process.env, NODE_ENV: "production", HOST: "127.0.0.1", WORKERS: "" },
  stdout: "ignore",
  stderr: "ignore",
} as const;
let built = "";
beforeAll(async () => {
  built = await mkProject("slow-uploads", FILES);
  expect(await Bun.spawn([process.execPath, CLI, "build", "."], { ...SETTINGS, cwd: built }).exited).toBe(0);
}, 60_000);

/** Each test has its own, so that all of them can run at once and none takes the memory of another. */
async function startServer(engine: string) {
  const cwd = mkTmp(`slow-uploads-${engine}`);
  cpSync(built, cwd, { recursive: true });
  const port = freePort();
  const command = [process.execPath, "--preload", SHORT_WAITS, CLI, "start", ".", "--engine", engine];
  const server = Bun.spawn(command, { ...SETTINGS, cwd, env: { ...SETTINGS.env, PORT: String(port) } });
  await waitUntilReady(server, port, "/");
  return { port, [Symbol.dispose]: () => server.kill("SIGKILL") };
}

const READERS = [
  "yes",
  "passes-on",
  "uploads",
  "file",
  "child",
  "child-body",
  "no",
  "slowly-answered",
  "after-its-answer",
  "too-late",
  "sent-back",
];

describe.concurrent.each(["bun", "blood"])("a slow upload to %s, where a connection may wait 14 seconds", (engine) => {
  test("takes as long as it needs, and leaves the site its full time to answer", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const answers = await Promise.all([
      upload(port, { bytes: 60 * KB, seconds: everySecond(3 * KB, 20) }),
      upload(port, { bytes: 8 * KB, seconds: everySecond(KB, 8), path: "/api/size/12500" }),
      upload(port, { bytes: 60 * KB, seconds: [20 * KB, ...everySecond(0, 11), 40 * KB] }),
      upload(port, { bytes: KB, seconds: [...everySecond(0, 11), KB] }),
    ]);
    expect(answers.map(Number)).toEqual([60 * KB, 8 * KB, 60 * KB, KB]);
  }, 40_000);

  test("a page may take as long to answer", async () => {
    using server = await startServer(engine);
    const { port } = server;
    expect(await (await fetch(`http://127.0.0.1:${port}/late/`)).text()).toContain("Late</main>");
  }, 40_000);

  test("ends when nothing more arrives, or next to nothing, also after a lot at once", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const answers = await Promise.all([
      upload(port, { bytes: 60 * KB, seconds: [KB] }),
      upload(port, { bytes: 2 * KB, seconds: everySecond(1, 60) }),
      upload(port, { bytes: 60 * KB, seconds: everySecond(1, 60) }),
      upload(port, { bytes: 9000 * KB, seconds: [8000 * KB, ...everySecond(1, 60)] }),
    ]);
    expect(answers).toEqual(["", "", "", ""]);
  }, 40_000);

  test("a thousand of them don't keep others from their pages, and all of them end", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const slow = Array.from({ length: 1000 }, () => upload(port, { bytes: 60 * KB, seconds: everySecond(1, 60) }));
    await Bun.sleep(3000);
    const pages = await Promise.all(
      Array.from({ length: 50 }, (_, visit) => fetch(`http://127.0.0.1:${port}/${visit % 2 ? "ask/" : ""}`)),
    );
    expect(new Set(pages.map((page) => page.status))).toEqual(new Set([200]));
    expect(new Set(await Promise.all(slow))).toEqual(new Set([""]));
  }, 60_000);

  test("a form whose connection ends says that it may not have arrived, and keeps what was typed", async () => {
    if (skipIfNoChromium("slow form")) return;
    using server = await startServer(engine);
    const { port } = server;
    await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
    using page = await openPage(chrome);
    using line = await badLine(port);
    await page.open(`http://127.0.0.1:${line.port}/ask/`);
    await page.waitFor(`document.readyState === "complete" && window.__bloodjetNav`);
    await page.run(`(document.querySelector("textarea").value = "typed".repeat(6000),
      document.querySelector("button").click())`);
    // Chromium sends it once more by itself when the connection was used before, so this can take two waits.
    await page.waitFor(`document.querySelector("form [role=alert]")`, 50);
    expect(await page.run<string>(`document.querySelector("form [role=alert]").textContent`)).toBe(
      "Something went wrong, but the form may have been received",
    );
    expect(await page.run<number>(`document.querySelector("textarea").value.length`)).toBe(30_000);
  }, 80_000);
});

describe.concurrent.each(["bun", "blood"])("large bodies on %s, with 48 MB of memory for all", (engine) => {
  test("those who hold a place and hardly go on lose it, and a steady photo and a small form get through", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const MB = KB * KB;
    const nearlyAll = { bytes: 10 * MB, seconds: [9 * MB, ...everySecond(1.5 * KB, 60)] };
    const form = "Content-Type: application/x-www-form-urlencoded\r\nAccept: text/html\r\n";
    const slowForm = uploadRaw(port, {
      ...nearlyAll,
      bytes: 9.5 * MB,
      path: "/ask/",
      head: form.replace("application/x-www-form-urlencoded", "multipart/form-data; boundary=b"),
    });
    await Bun.sleep(1500);
    const [photo, smallForm] = await Promise.all([
      upload(port, { bytes: 8 * MB, seconds: everySecond(0.5 * MB, 16) }),
      uploadRaw(port, { bytes: 1000, seconds: everySecond(100, 10), path: "/ask/", head: form }),
    ]);

    expect(photo).toBe(String(8 * MB));
    expect(smallForm).toStartWith("HTTP/1.1 303");
    const page = await slowForm;
    expect(page).toStartWith("HTTP/1.1 503");
    expect(page).toContain("Retry-After: 5");
    expect(page).toContain("what you typed is still there");
  }, 60_000);

  test("those who send large bodies slowly keep nobody from sending forms and JSON", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const json = "Content-Type: application/json\r\n";
    const form = "Content-Type: multipart/form-data; boundary=b\r\n";
    const steady = [
      upload(port, { bytes: 10 * KB * KB, seconds: everySecond(0.625 * KB * KB, 16), head: form }),
      upload(port, { seconds: [...everySecond(50 * KB, 15), 0], head: json }),
    ];
    await Bun.sleep(1500);
    const sizes = Array.from({ length: 40 }, (_, visit) => (visit % 2 ? KB : 100) * KB);
    const answers = await Promise.all(
      sizes.map((bytes) => upload(port, { bytes, seconds: [bytes], head: bytes === KB * KB ? form : json })),
    );
    expect(answers.map(Number)).toEqual(sizes);
    expect((await Promise.all(steady)).map(Number)).toEqual([10 * KB * KB, 750 * KB]);
  }, 60_000);

  test("a visitor whose form is refused while the browser still sends it sees why", async () => {
    if (skipIfNoChromium("refused form")) return;
    using server = await startServer(engine);
    const { port } = server;
    const MB = KB * KB;
    await using chrome = await launchChrome().then((it) => ({ ...it, [Symbol.asyncDispose]: it.close }));
    for (const hasScripts of [true, false]) {
      using page = await openPage(chrome);
      await page.open(`http://127.0.0.1:${port}/video/`);
      await page.waitFor(`document.readyState === "complete" && window.__bloodjetNav`);
      if (!hasScripts) {
        await page.turnOffScripts();
        await page.open(`http://127.0.0.1:${port}/video/`);
        await page.waitFor(`document.readyState === "complete" && !window.__bloodjetNav`);
      }
      // The form may take a film of this size, but not on a server with so little memory.
      await page.run(`(() => {
        const files = new DataTransfer();
        files.items.add(new File([new Uint8Array(${100 * MB})], "film.bin"));
        document.querySelector("[name=file]").files = files.files;
        document.querySelector("button").click();
      })()`);
      if (hasScripts) {
        await page.waitFor(`document.querySelector("form [role=alert]")`, 20);
        const notice = await page.run<string>(`document.querySelector("form [role=alert]").textContent`);
        expect(notice).toBe("Form not sent: Too large (max. 10.5 MB)");
      } else {
        await page.waitFor(`document.title.startsWith("Too large")`, 20);
        expect(await page.run<string>("document.body.innerText")).toContain("what you typed is still there");
      }
    }
  }, 60_000);

  test("those who wait until the site reads get through while there is room, and the rest are refused", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const size = 1.5 * KB * KB;
    const send = (count: number, reads: string) =>
      Promise.all(
        Array.from({ length: count }, () =>
          upload(port, { bytes: size, seconds: [size], path: `/api/later/${reads}?all=${count}` }),
        ),
      );
    for (const reads of ["yes", "passes-on", "uploads", "file", "child", "child-body"]) {
      // What is passed on to this server itself counts twice, the second time as one of unknown size.
      const few = reads === "passes-on" ? 10 : 15;
      expect([reads, new Set(await send(few, reads))]).toEqual([reads, new Set([String(size)])]);
      const many = await send(100, reads);
      // There each needs a second place while it holds the first, so when all come at once it can be that nobody gets both.
      const some = reads === "passes-on" ? [...many, String(size)] : many;
      expect([reads, new Set(some)]).toEqual([reads, new Set([String(size), "Server busy"])]);
      // No more than 32 of 1.5 MB fit into the 48 MB.
      expect(many.filter((answer) => answer !== "Server busy").length).toBeLessThanOrEqual(32);
      // A place is free once the server is done with the request, which is a moment after its answer has arrived.
      await Bun.sleep(500);
    }
    // Who doesn't want the body has the last word, with or without room for it.
    expect(new Set(await send(100, "no"))).toEqual(new Set(["not wanted"]));
  }, 60_000);

  test("what Bun reads by itself for a file or a child process is whole, or refused", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const MB = KB * KB;
    const readers = ["file", "child", "child-body"];
    const steady = readers.map((reads) =>
      upload(port, { bytes: 3 * MB, seconds: everySecond(0.5 * MB, 6), path: `/api/later/${reads}` }),
    );
    // By now all of them are being read, so they don't count as waiting any more.
    await Bun.sleep(3500);
    const waiting = Array.from({ length: 100 }, () =>
      upload(port, { bytes: 1.5 * MB, seconds: [1.5 * MB], path: "/api/later/no" }),
    );
    expect((await Promise.all(steady)).map(Number)).toEqual([3 * MB, 3 * MB, 3 * MB]);
    await Promise.all(waiting);

    const inPieces = () =>
      new ReadableStream({
        start: (controller) => {
          for (let sent = 0; sent < 12; sent++) controller.enqueue(new Uint8Array(MB));
          controller.close();
        },
      });
    const tooLarge = await Promise.all(
      readers.map((reads) =>
        fetch(`http://127.0.0.1:${port}/api/later/${reads}`, { method: "POST", body: inPieces() }),
      ),
    );
    expect(tooLarge.map((answer) => answer.status)).toEqual([413, 413, 413]);
  }, 60_000);

  test("the server stays when a visitor hangs up before a child process reads the body", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const seconds = [[], [100 * KB]];
    const uploads = ["child", "child-body"].flatMap((reads) =>
      seconds.map((sent) => upload(port, { bytes: KB * KB, seconds: sent, path: `/api/later/${reads}` })),
    );
    await Bun.sleep(1500);
    for (const socket of openUploads) if (socket.remotePort === port) socket.destroy();
    await Promise.all(uploads);
    await Bun.sleep(1500);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
  }, 20_000);

  test("who waits for one place and then for another gets an answer as soon as who waits for one", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const send = (wait = 0) =>
      upload(port, { bytes: 10 * KB * KB, seconds: [10 * KB * KB], path: `/api/size/${wait}` });
    // The site works on the first for so long that both others give up. Until then the second one is in the way of the last.
    void send(22_000);
    await Bun.sleep(1000);
    const second = send();
    await Bun.sleep(3000);
    expect([await send(), await second]).toEqual(["Server busy", "Server busy"]);
  }, 60_000);

  test("the time that somebody needs to send a large form doesn't count as waiting", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const MB = KB * KB;
    void upload(port, { bytes: 10 * MB, seconds: everySecond(2.5 * MB, 4), path: "/api/size/16000" });
    await Bun.sleep(1000);
    // Waits until all of the first has arrived, sends for longer than anybody may wait, and waits again until that one is done.
    const slow = upload(port, { bytes: 10 * MB, seconds: everySecond(0.625 * MB, 16) });
    expect(await slow).toBe(String(10 * MB));
  }, 60_000);

  test("the memory of those who are refused, and of those whose time runs out, is free again", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const held = async () => Number(await (await fetch(`http://127.0.0.1:${port}/api/held`)).text());
    const waitUntil = async (isSo: (bytes: number) => boolean) => {
      while (!isSo(await held())) await Bun.sleep(50);
    };
    const MB = KB * KB;
    const senders = Array.from({ length: 6 }, () => upload(port, { bytes: 10 * MB, seconds: [9 * MB] }));
    await waitUntil((bytes) => bytes >= 9 * MB);
    const answers = await Promise.all(senders);
    expect(new Set(answers)).toEqual(new Set(["Server busy", ""]));
    await waitUntil((bytes) => bytes === 0);
    // The first form of a browser is only let pass, so that it comes again with a cookie. This one hangs up before that.
    const head =
      "Sec-Fetch-Mode: navigate\r\nSec-Fetch-Site: same-origin\r\nContent-Type: multipart/form-data; boundary=b\r\n";
    const leaving = upload(port, { bytes: 9 * MB, seconds: [MB], path: "/video/", head });
    await waitUntil((bytes) => bytes > 0);
    for (const socket of openUploads) if (socket.remotePort === port) socket.destroy();
    await leaving;
    await waitUntil((bytes) => bytes === 0);
  }, 60_000);
});

describe.concurrent.each(["bun", "blood"])("visitors who leave %s", (engine) => {
  test("nothing stays counted, wherever their request is", async () => {
    using server = await startServer(engine);
    const { port } = server;
    const held = async () => Number(await (await fetch(`http://127.0.0.1:${port}/api/held`)).text());
    const paths = [...READERS.map((reads) => `/api/later/${reads}`), "/api/size/3000", "/ask/", "/video/"];
    const browser = "Sec-Fetch-Mode: navigate\r\nSec-Fetch-Site: same-origin\r\n";
    const visit = async (path: string, bytes: number, sent: number, stays: number) => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.on("error", () => {});
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: ${bytes}\r\n${browser}Content-Type: multipart/form-data; boundary=b\r\n\r\n`,
      );
      socket.write(Buffer.alloc(sent));
      await Bun.sleep(stays);
      // Some send the rest first, perhaps after they have had an answer.
      if (sent % 2) socket.write(Buffer.alloc(bytes - sent), () => socket.destroy());
      else socket.destroy();
    };
    for (const path of paths) {
      const visitors = Array.from({ length: 12 }, () => {
        const bytes = Math.ceil(Math.random() ** 3 * 3 * KB * KB) + 1;
        return visit(path, bytes, Math.floor(Math.random() * bytes), Math.random() * 4000);
      });
      await Promise.all(visitors);
      let last = -1;
      for (let waited = 0; waited < 80 && last !== 0; waited++) {
        last = await held();
        await Bun.sleep(100);
      }
      expect([path, last]).toEqual([path, 0]);
    }
  }, 120_000);
});

afterAll(cleanup);
