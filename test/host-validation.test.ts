import { afterAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import { publish } from "../src/build/build";
import { admit, admitPathname } from "../src/routing/admit";
import { createTempTracker, mulberry32, pick, rawHttpRequest, testSeeds } from "./security/helpers";

const { mkProject, cleanup } = createTempTracker();
afterAll(cleanup);

test("admit validates Host and rejects malformed/unsafe paths with bare 400", async () => {
  const ok = admit(new Request("http://good.local:4381/a", { headers: { Host: "good.local:4381" } }));
  expect(ok.ok).toBe(true);
  if (ok.ok) expect(ok.pathname).toBe("/a");

  // Malformed Host header -> bare 400
  const badHost = admit(new Request("http://good.local:4381/b", { headers: { Host: "evil.com/../../bad" } }));
  expect(badHost.ok).toBe(false);
  if (!badHost.ok) {
    expect(badHost.response.status).toBe(400);
    expect(await badHost.response.text()).toBe("");
  }

  // Single-decoded canonical paths pass
  const encAscii = admit(new Request("http://good.local/%61dmin/"));
  expect(encAscii.ok).toBe(true);
  if (encAscii.ok) {
    expect(encAscii.pathname).toBe("/admin/");
    expect(new URL(encAscii.req.url).pathname).toBe("/admin/");
  }

  const nfc = admit(new Request("http://good.local/caf%C3%A9/"));
  expect(nfc.ok).toBe(true);
  if (nfc.ok) expect(nfc.pathname).toBe("/café/");

  // Syntactic rejections via admit() (paths preserved by new Request) -> bare 400 with empty body
  const rejectedUrls = [
    "http://good.local/%E0%A4%A/", // malformed %
    "http://good.local/%zz", // malformed %
    "http://good.local/a/%2f/b", // encoded /
    "http://good.local/a/%2F/b", // encoded /
    "http://good.local/a/%5c/b", // encoded \
    "http://good.local/a/%5C/b", // encoded \
    "http://good.local/a/%00/b", // NUL control char
    "http://good.local/a/%1f/b", // ASCII control char
    "http://good.local/a/%7f/b", // DEL control char
    "http://good.local/a/%2520/b", // double-encoded %25..
    "http://good.local/a/%252e%252e/b", // double-encoded ..
    "http://good.local/cafe%CC%81/", // non-NFC NFD Unicode
    "http://good.local/a//b", // empty segment
  ];
  for (const rawUrl of rejectedUrls) {
    const res = admit(new Request(rawUrl));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.response.status).toBe(400);
      expect(await res.response.text()).toBe("");
    }
  }

  // Raw wire paths (dot segments, raw backslashes, control chars, etc.) rejected by admitPathname & admit
  const rejectedRawPaths = [
    "/a/../b",
    "/a/./b",
    "/a/.",
    "/a/..",
    "/.",
    "/..",
    "/a/%2e/b",
    "/a/%2e%2e/b",
    "/%2e",
    "/%2e%2e",
    "/a/..md",
    "/a/...md",
    "/a/%2e%2e%2emd",
    "/...md/index.md",
    "/a\\b",
    "/a//b",
    "//a",
    "/a/\x00/b",
    "/a/\x1f/b",
    "/a/\x7f/b",
    "/cafe\u0301/",
  ];
  for (const rawPath of rejectedRawPaths) {
    expect(admitPathname(rawPath)).toBeNull();
    const fakeReq = {
      url: "http://good.local" + rawPath,
      method: "GET",
      headers: new Headers({ host: "good.local" }),
    } as unknown as Request;
    const res = admit(fakeReq);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.response.status).toBe(400);
  }
});

/** Parts of an address, in any order and number. Most are odd. */
const PATH_PARTS =
  "/ / / a B-c_1 x.y . .. ... // %61 %2e %2F %5c %00 %25 %2525 % \\ ~ : @ ; , + é \u0301 \x7f \n ? # q=1".split(" ");
const HOSTS = [
  "good.local",
  "GOOD.local",
  "good.local:80",
  "good.local:4381",
  "[::1]:80",
  "1.2",
  "bad host",
  "a@b",
  "a..b",
  "",
];
const ORIGINS = [
  "http://good.local",
  "https://good.local",
  "http://GOOD.local",
  "http://good.local:80",
  "http://u@good.local",
];
const ODD_ORIGINS = [
  "http://good.localx",
  "http://good.local:4381",
  "http://[::1]",
  "http://1.2",
  "ftp://good.local",
  "",
];

test.each(testSeeds())(
  "a host that was admitted before changes nothing for the next request, BLOODJET_SEED=%d",
  (seed) => {
    const rand = mulberry32(seed);
    // Bun's own Request would tidy these addresses first.
    const ask = (host: string, url: string) => {
      const headers = new Headers({ host, "X-Kept": "1", Connection: "x-dropped", "X-Dropped": "1" });
      const answer = admit({ url, method: "GET", headers } as unknown as Request);
      if (!answer.ok) return answer.response.status;
      return {
        pathname: answer.pathname,
        href: answer.url?.href ?? answer.req.url,
        url: answer.req.url,
        headers: [...answer.req.headers],
      };
    };
    let admittedCount = 0;
    for (let i = 0; i < 5000; i++) {
      const host = pick(rand, HOSTS);
      const origin = pick(rand, rand() < 0.7 ? ORIGINS : ODD_ORIGINS);
      const url = origin + Array.from({ length: Math.floor(rand() * 7) }, () => pick(rand, PATH_PARTS)).join("");
      ask("another.local", "http://another.local/");
      const first = ask(host, url);
      ask(host, `${origin}/`);
      expect(ask(host, url), JSON.stringify({ host, url })).toEqual(first);
      if (typeof first !== "number") admittedCount++;
    }
    expect(admittedCount).toBeGreaterThan(300);
  },
);

test("an empty Host is refused, also as the first request a server gets", async () => {
  const root = await mkProject("empty-host", {
    "site.tsx": `export default { pages: [{ path: "/", meta: { title: "Home" }, body: <main>Home</main> }] };`,
  });
  await publish(root, { json: true });
  const script = `
    const { start } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/server/serve.ts"))});
    console.log((await start(${JSON.stringify(root)}, 0)).port);`;
  await using server = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  let output = "";
  const decoder = new TextDecoder();
  for await (const chunk of server.stdout) {
    output += decoder.decode(chunk, { stream: true });
    if (/^\d+$/m.test(output)) break;
  }
  const port = Number(/^\d+$/m.exec(output)![0]);
  const statusFor = async (host: string) => (await rawHttpRequest(port, "GET", "/", { Host: host })).status;
  expect(await statusFor("")).toBe(400);
  expect(await statusFor("own.example")).toBe(200);
  for (const host of ["", "bad host", "a/b", "own.example, own.example"]) expect(await statusFor(host), host).toBe(400);
});
