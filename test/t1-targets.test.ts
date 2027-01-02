import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import {
  createTempTracker,
  cspSha256,
  freePort,
  mulberry32,
  randomRequest,
  rawHttpRequest,
  simplerRequests,
  smallestCase,
  testSeeds,
  validPngBytes,
  waitUntilReady,
  type RawHttpResponse,
  type WireRequest,
  withoutFormSignature,
} from "./security/helpers";
import { bunOnVercel, IS_WIN, hasPinnedBlood, linkDirSync, withoutRandomNames, scanFiles } from "./_platform";

/**
 * Every site is built once and served by each target in its own process, so all answer real HTTP. The last is `start`
 * without the shortcut for pages whose headers Bloodjet wrote itself, so the shortcut must not change any header.
 */
const ALL_TARGETS = ["start", "docker", "binary", "vercel", "blood", "start that reads all headers"] as const;
/** Without Blood, `--engine blood` starts Bun, which would pass every test here in its place. */
const hasBlood = hasPinnedBlood();
const TARGETS = ALL_TARGETS.filter((target) => target !== "blood" || hasBlood);
const WITHOUT_EXTRAS = "start without what changes no answer";
/** The other ways to run a site. Its answers may differ there, but the promises hold. */
const OTHER_WAYS = ["start without NODE_ENV", WITHOUT_EXTRAS, "dev"] as const;
type Target = (typeof ALL_TARGETS)[number] | (typeof OTHER_WAYS)[number];

/** Enough to see what they have in common. */
const MOST_PROBLEMS = 30;
const REQUESTS_PER_SEED = Number(Bun.env.BLOODJET_REQUESTS ?? 300);
const OWN_HOST = "own.example";
const PRIVATE_TEXT = "ONLY-FOR-MEMBERS";
const FOREIGN_TEXT = "NOT-RENDERED-HERE";
const UNLISTED_TEXT = "NOT-PART-OF-THE-BUILD";
const CLI = resolve(import.meta.dir, "../src/cli.ts");
const READ_ALL_HEADERS = resolve(import.meta.dir, "security/read-all-headers.ts");
const RECORD_STEPS = resolve(import.meta.dir, "security/record-steps.ts");
const { mkProject, cleanup } = createTempTracker();

const PAGES = `
  { path: "/", meta: { title: "Home", description: "Home" }, body: <main><h1>Home</h1><img src={pic} alt="" /></main> },
  { path: "/about/", meta: { title: "About", description: "About" }, body: <main><h1>About us</h1></main> },
  { path: "/عن/", meta: { title: "Unicode", description: "Unicode" }, body: <main>Unicode</main> },
  { path: "/private/", meta: { title: "Private" }, body: <main>${PRIVATE_TEXT}</main> },
  { path: "/private/live/", meta: { title: "Private" }, render: () => <main>${PRIVATE_TEXT}</main> },
  { path: "/live/", meta: { title: "Live" }, render: (ctx) => <main>who:{ctx.cookies.get("who") ?? "nobody"}</main> },
  { path: "/shared/", meta: { title: "Shared" }, revalidate: 600, render: () => <main>For everyone</main> },
  {
    path: "/shared/[id]/",
    meta: { title: "Item" },
    revalidate: 600,
    render: (ctx) => <main>item:{ctx.params.id}</main>,
  },
  {
    path: "/personal/",
    meta: { title: "Personal" },
    revalidate: 600,
    render: () => <main>Shell<Visitor /></main>,
  },
  {
    path: "/slow/",
    meta: { title: "Slow" },
    render: () => <main><Defer fallback={<i>wait</i>}>{async () => <b>later</b>}</Defer></main>,
  },
  {
    path: "/form/",
    meta: { title: "Form" },
    render: (ctx) => <main><form method="post"><input name="a" /></form>{ctx.result?.errors?.a}</main>,
    action: formAction((d) => (d.a === "1" ? d : fail({ a: "wrong" })), () => void changes.count++),
  },
  {
    path: "/large-form/",
    meta: { title: "Large form" },
    render: () => <main />,
    action: formAction(({ file }) => void (changes.count += file.size), { maxBytes: 12 * 1024 * 1024 }),
  },
  {
    path: "/raw-form/",
    meta: { title: "Raw form" },
    render: () => <main />,
    action: async (req) => void (changes.count += (await req.formData()).get("file").size),
  },
  {
    path: "/cookies/",
    meta: { title: "Cookies" },
    render: ({ cookies }) => (cookies.set("page", "1"), cookies.set(new Bun.Cookie("made", "1")), cookies.delete("who"), <main />),
    action: (_req, { cookies }) => (cookies.set("action", "1", { maxAge: 60 }), new Response("set")),
  },
  { path: "/received/", meta: { title: "Received" }, render: (ctx) => <main>{received(ctx.request)}</main> },
  { path: "/go/", meta: { title: "Go" }, render: () => redirect("/about/") },
  { path: "/boom/", meta: { title: "Boom" }, render: () => { throw new Error("INTERNAL-DETAIL"); } },
`;

const IMPORTS = `
  import { Defer, personal, redirect } from "bloodjet";
  import { fail, formAction } from "bloodjet/forms";
  import { composeMiddleware } from "bloodjet/server";
  import { createI18n } from "bloodjet/i18n";
  import { changes } from "./changes";
  import { received } from "./received";
  import pic from "./pic.png";
  const Visitor = personal("targets-visitor", (_props, { request }) => <b>{request.headers.get("cookie") ?? "nobody"}</b>);
  const members = {
    match: "/private",
    handle: (req, ctx, next) => (ctx.cookies.get("member") === "yes" ? next() : new Response("Members only", { status: 401 })),
  };
  const isRecorded = (req) => /received\\/?$/.test(new URL(req.url).pathname);
  const recorder = async (req, ctx, next) => {
    if (!isRecorded(req)) return next();
    const seen = received(req);
    const res = await next();
    res.headers.set("X-Middleware-Received", seen);
    return res;
  };
`;

const SITES: Record<string, string> = {
  plain: `${IMPORTS} export default { visitor: null, origin: "https://${OWN_HOST}", preview: false, pages: [${PAGES}] };`,
  // Its origin comes from the environment, as on a host that only sets SITE_URL.
  rules: `${IMPORTS}
    export default { visitor: null,
      csp: true,
      middleware: {
        match: ["/private", "/received", "/api/received", "/hook/received"],
        handle: (req, ctx, next) => (isRecorded(req) ? recorder : members.handle)(req, ctx, next),
      },
      redirects: [{ from: "/old/", to: "/about/", status: 301 }, { from: "/user/:id", to: "/shared/:id/" }],
      rewrites: [{ from: "/alias/", to: "/about/" }, { from: "/hidden/", to: "/private/" }],
      headers: [{ match: "/about/", set: { "X-About": "yes" } }],
      pages: [${PAGES}],
    };`,
  mounted: `${IMPORTS}
    const i18n = createI18n({ locales: ["en", "ar"], defaultLocale: "en", prefix: "as-needed", messages: { en: {}, ar: {} } });
    const guard = async (req, ctx, next) =>
      /^\\/app\\/(ar\\/)?private(\\/|$|\\.)/.test(decodeURIComponent(new URL(req.url).pathname)) ? members.handle(req, ctx, next) : next();
    export default {
      origin: "https://${OWN_HOST}",
      basePath: "/app",
      trailingSlash: false,
      navigation: true,
      middleware: composeMiddleware(recorder, guard, i18n.middleware()),
      visitor: null, pages: [
        ...i18n.pages([{ path: "/", page: (locale) => ({ meta: { title: "Home", description: "Home" }, body: <main>Home {locale}</main> }) }]),
        ...[${PAGES}].filter((page) => page.path !== "/").map((page) => (page.render ? page : { ...page, path: page.path.replace(/(.)\\/$/, "$1") })),
      ],
    };`,
};

const FILES = {
  "changes.ts": `export const changes = (globalThis.changes ??= { count: 0 });`,
  "received.ts": `export const received = (req) =>
    [...req.headers].filter(([name]) => name !== "host").map(([name, value]) => name + "=" + value).sort().join("&");`,
  "pic.png": validPngBytes(),
  "public/hello.txt": "hello from public\n",
  "public/icon.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>1</script></svg>`,
  "public/.well-known/security.txt": "Contact: mailto:a@own.example\n",
  "public/.env": UNLISTED_TEXT,
  "public/upload.html": `<main>${FOREIGN_TEXT}</main>`,
  "public/upload/index.html": `<main>${FOREIGN_TEXT}</main>`,
  "routes/letter/route.ts": `export const GET = () => new Response("<main>${FOREIGN_TEXT}</main>", {
      headers: { "Content-Type": "text/html", "X-Bloodjet-Page": "1", "Content-Security-Policy": "sandbox" },
    });`,
  "public/private/report.txt": PRIVATE_TEXT,
  "api/changes.ts": `import { changes } from "../changes";
    export const GET = () => Response.json("changes");
    export const POST = () => (changes.count++, Response.json("changed"));
    export const DELETE = POST;`,
  "api/cookies.ts": `export const GET = (req, { cookies }) => {
      cookies.set("api", "1");
      cookies.set("open", "1", { httpOnly: false, sameSite: "strict" });
      return new Response("set");
    };`,
  "api/count.ts": `import { changes } from "../changes";
    export const GET = () => Response.json(changes);`,
  "api/echo/[id].ts": `export const GET = (req, { params }) => Response.json({ id: params.id });`,
  "api/received.ts": `import { received } from "../received";
    export const GET = (req) => new Response(received(req));
    export const POST = async (req) => new Response(received(req) + " body:" + (await req.text()));`,
  "api/private/data.ts": `export const GET = (req, { cookies }) =>
    cookies.get("member") === "yes" ? Response.json("${PRIVATE_TEXT}") : new Response("Members only", { status: 401 });`,
  "routes/files/[...path]/page.tsx": `export const meta = { title: "Files" };
    export default ({ params }) => <main>{params.path.join("|")}</main>;`,
  "routes/notes/page.md": "---\ntitle: Notes\n---\n# Notes\n\nPlain *Markdown*.",
  "routes/account/page.tsx": `export const meta = { title: "Account" };
    export const render = ({ cookies }) => <main>account:{cookies.get("who") ?? "nobody"}</main>;`,
  "routes/hook/received/route.ts": `import { received } from "../../../received";
    export const GET = (req) => new Response(received(req));`,
  "routes/hook/route.ts": `import { changes } from "../../changes";
    export const GET = () => Response.json("hook");
    export const POST = () => (changes.count++, Response.json("changed"));`,
};

const PATHS = [
  ...[
    "/",
    "/about/",
    "/%D8%B9%D9%86/",
    "/private/",
    "/private/live/",
    "/live/",
    "/shared/",
    "/shared/7/",
    "/personal/",
    "/slow/",
  ],
  ...[
    "/cookies/",
    "/api/cookies",
    "/form/",
    "/go/",
    "/boom/",
    "/missing/",
    "/404",
    "/500",
    "/files/a/b/",
    "/notes/",
    "/account/",
    "/hook",
  ],
  ...[
    "/api/changes",
    "/api/echo/7",
    "/api/private/data",
    "/api/missing",
    "/hello.txt",
    "/icon.svg",
    "/private/report.txt",
    "/upload.html",
    "/upload/",
    "/letter",
  ],
  ...[
    "/.well-known/security.txt",
    "/.env",
    "/.bloodjet",
    "/later.txt",
    "/admin/",
    "/sitemap.xml",
    "/robots.txt",
    "/llms.txt",
  ],
  ...["/shared/50%25/", "/user/50%25", "/account/%25/"],
  ...["/llms-full.txt", "/about.md", "/private.md", "/old/", "/user/7", "/alias/", "/hidden/", "/_bloodjet/health"],
  ...["/_bloodjet/image?url=http://evil.example/a.png&w=64", "/_bloodjet/og/", "/_bloodjet/"],
];

/**
 * Not compared: these belong to one connection, except that copying dist/ gives each target its own file times and each
 * cache was filled in its own second.
 */
const IGNORED_HEADERS = new Set([
  "date",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "last-modified",
  "age",
]);

type Server = { target: Target; port: number; process: Bun.Subprocess };

async function run(command: string[], cwd: string, env: Record<string, string> = {}): Promise<void> {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...process.env, NODE_ENV: "production", ...env },
    stderr: "pipe",
    stdout: "ignore",
  });
  if ((await child.exited) !== 0)
    throw new Error(`${command.slice(1).join(" ")}\n${await Bun.readableStreamToText(child.stderr)}`);
}

type Serving = {
  workers?: number;
  /** The folder the binary runs in. Files there are not part of the site. */
  binaryIn?: string;
  targets?: readonly Target[];
  env?: Record<string, string>;
  /** What one of them has instead. */
  envOf?: Partial<Record<Target, Record<string, string | undefined>>>;
};

async function serveEverywhere(
  root: string,
  { workers = 1, binaryIn = "public", targets = TARGETS, env: shared = {}, envOf = {} }: Serving = {},
): Promise<Server[]> {
  const siteUrl = { SITE_URL: `https://${OWN_HOST}`, ...shared };
  for (const target of ["vercel", "docker", "binary"] as const) {
    if (!targets.includes(target)) continue;
    await run(
      [process.execPath, CLI, "build", ".", "--target", target, "--outfile", "app"].slice(
        0,
        target === "binary" ? 8 : 6,
      ),
      root,
      siteUrl,
    );
  }
  // Anything that reaches dist/ after the build is not part of the site.
  await Bun.write(join(root, "dist/later.txt"), UNLISTED_TEXT);
  await Bun.write(join(root, "dist/admin/index.html"), UNLISTED_TEXT);
  await run(["cp", "-R", "dist", ".bloodjet/docker/dist"], root).catch(() => {});
  await Bun.write(
    join(root, "vercel.ts"),
    `import { createVercelSimulator } from ${JSON.stringify(resolve(import.meta.dir, "security/helpers.ts"))};
     Bun.serve({ hostname: "127.0.0.1", port: Number(Bun.env.PORT), fetch: await createVercelSimulator("${root}/.vercel/output") });`,
  );
  const commands: Record<Target, { command: string[]; cwd: string }> = {
    start: { command: [process.execPath, CLI, "start", "."], cwd: root },
    docker: { command: [process.execPath, "server.js"], cwd: join(root, ".bloodjet/docker") },
    binary: { command: [join(root, "app")], cwd: join(root, binaryIn) },
    vercel: {
      command: [targets.includes("vercel") ? await bunOnVercel(join(root, ".vercel/output")) : "", "vercel.ts"],
      cwd: root,
    },
    blood: { command: [process.execPath, CLI, "start", ".", "--engine", "blood"], cwd: root },
    "start that reads all headers": {
      command: [process.execPath, "--preload", READ_ALL_HEADERS, CLI, "start", "."],
      cwd: root,
    },
    "start without NODE_ENV": { command: [process.execPath, CLI, "start", "."], cwd: root },
    [WITHOUT_EXTRAS]: { command: [process.execPath, CLI, "start", "."], cwd: root },
    dev: { command: [process.execPath, CLI, "dev", "."], cwd: root },
  };
  const servers = targets.map((target) => {
    const port = freePort();
    const { command, cwd } = commands[target];
    const env = {
      ...process.env,
      ...siteUrl,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      WORKERS: String(workers),
      PORT: String(port),
      ...envOf[target],
    };
    return { target, port, process: Bun.spawn(command, { cwd, env, stdout: "ignore", stderr: "pipe" }) };
  });
  await Promise.all(servers.map(({ port, process: child }) => waitUntilReady(child, port, "/about/")));
  const blood = servers.find(({ target }) => target === "blood");
  const isBlood =
    !blood || (await send(blood, { method: "PROPFIND", path: "/", headers: { Host: OWN_HOST } })).status === 400;
  if (!isBlood)
    throw new Error("Blood could not start here, so Bun answers in its place. It also needs clang and lld.");
  return servers;
}

function decodedBody({ headers, bytes }: RawHttpResponse): string {
  if (!bytes.length) return "";
  switch (headers.get("content-encoding")) {
    case "gzip":
      return Buffer.from(Bun.gunzipSync(new Uint8Array(bytes))).toString();
    case "br":
      return require("node:zlib").brotliDecompressSync(bytes).toString();
    case "zstd":
      return Bun.zstdDecompressSync(bytes).toString();
    default:
      return bytes.toString();
  }
}

type Answer = {
  status: number;
  body: string;
  headers: Record<string, string>;
  hasWrongLength: boolean;
  /** No request here brings a visit cookie, so every visit in an answer is a new one, and one of its own. */
  hasForeignVisit: boolean;
};

const seenVisits = new Set<string>();
function hasForeignVisit(texts: string[]): boolean {
  const visits = new Set(texts.flatMap((text) => text.match(/(?<=bj_visit=)[0-9a-f-]+/g) ?? []));
  const isForeign = visits.size > 1 || !visits.isDisjointFrom(seenVisits);
  for (const visit of visits) seenVisits.add(visit);
  return isForeign;
}

/** A header repeats the visit cookie. The names of cookies in it stay, because they are the same on every target. */
const withoutVisit = (text: string) =>
  text.replaceAll(/(?<=bj_visit=)[^;"]+/g, (visit) => visit.replaceAll(/[0-9a-f]{8}(?:-[0-9a-f-]{27})?/g, "RANDOM"));

/** What a visitor gets, without the nonce, the names and the seconds left that differ per request. */
function toAnswer(response: RawHttpResponse, acceptsCompression: boolean): Answer {
  const nonce = /'nonce-([^']+)'/.exec(response.headers.get("content-security-policy") ?? "")?.[1];
  const withoutNonce = (text: string) => (nonce ? text.replaceAll(nonce, "NONCE") : text);
  // start compresses during the build and the others when they boot, so the tag of compressed bytes is their own.
  const isCompressed = response.headers.has("content-encoding") || (response.status === 304 && acceptsCompression);
  const headers = [...response.headers].filter(
    ([name]) => !IGNORED_HEADERS.has(name) && !(name === "etag" && isCompressed) && name !== "set-cookie",
  );
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers.push(["set-cookie", cookies.join("\n")]);
  const length = response.headers.get("content-length");
  const body = decodedBody(response);
  return {
    status: response.status,
    hasWrongLength: response.bytes.length > 0 && length !== null && Number(length) !== response.bytes.length,
    hasForeignVisit: hasForeignVisit([body, ...headers.map(([, value]) => value)]),
    body: withoutRandomNames(withoutNonce(body)),
    headers: Object.fromEntries(
      headers.map(([name, value]) => [
        name,
        withoutVisit(withoutFormSignature(withoutNonce(value))).replaceAll(/(?<=ttl=|;[aw]=)\d+/g, "N"),
      ]),
    ),
  };
}

const send = async (server: Pick<Server, "target" | "port">, { method, path, headers, body }: WireRequest) =>
  toAnswer(await rawHttpRequest(server.port, method, path, headers, body), "Accept-Encoding" in headers);

/** Asks an endpoint of the test itself. `fetch` keeps the connection, so a busy test doesn't use up all that a computer has. */
const askTest = async (server: Server, path: string) =>
  (await fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { Host: OWN_HOST } })).text();

const changesOn = (server: Server, base: string) => askTest(server, `${base}/api/count`);

/** Judged from what a browser on another site can send, not from how the server decides. */
function comesFromAnotherSite({ headers }: WireRequest): boolean {
  const site = headers["Sec-Fetch-Site"];
  if (site) return site === "cross-site" || site === "same-site";
  return headers.Origin !== undefined && headers.Origin !== `https://${OWN_HOST}`;
}

const leavesTheSite = (location = "/"): boolean =>
  new URL(location, `https://${OWN_HOST}`).origin !== `https://${OWN_HOST}`;

/** The first is the site's own choice. The others hold a random mark and a language, which say nothing about a visitor. */
const OPEN_COOKIES = ["open", "__Host-bj_visit", "bj_locale"];

function isGuarded(line: string): boolean {
  const { name, httpOnly, secure, sameSite, path } = Bun.Cookie.parse(line);
  return (
    secure &&
    path === "/" &&
    httpOnly !== OPEN_COOKIES.includes(name) &&
    sameSite === (name === "open" ? "strict" : "lax")
  );
}

/** Random requests also hold broken characters, which `decodeURIComponent` can't read. */
const asciiDecoded = (path: string) => path.replaceAll(/%[0-7][0-9a-f]/gi, decodeURIComponent);

/** What must hold for every answer on its own, whatever the other targets say. */
function brokenPromises(request: WireRequest, answer: Answer, guardsPages: boolean): string[] {
  const { status, body, headers } = answer;
  const all = `${body}\n${JSON.stringify(headers)}`;
  const cookie = request.headers.Cookie ?? "";
  const who = /who=([^;]+)/.exec(cookie)?.[1];
  const isPublic = /public|s-maxage/.test(headers["cache-control"] ?? "");
  const foundVisitors = all.match(/visitor-\d+/g) ?? [];
  const mark = headers["x-bloodjet-page"];
  const cookies = headers["set-cookie"]?.split("\n") ?? [];
  const isHtml = (headers["content-type"] ?? "").includes("html");
  const checks: [string, boolean][] = [
    ["says it rendered HTML that came from elsewhere", isHtml && (mark ?? "0") !== "0" && body.includes(FOREIGN_TEXT)],
    [
      "does not mark a page it rendered",
      isHtml && body.includes("<main") && !body.includes(FOREIGN_TEXT) && mark !== "1",
    ],
    [
      "shows members-only text to a visitor who is not a member",
      guardsPages && all.includes(PRIVATE_TEXT) && !cookie.includes("member=yes"),
    ],
    ["serves a file that is not part of the build", all.includes(UNLISTED_TEXT)],
    ["shows one visitor's cookie to another", foundVisitors.some((visitor) => visitor !== who)],
    ["shows the visit of another visitor", answer.hasForeignVisit],
    ["puts a cookie value in a public answer", isPublic && foundVisitors.length > 0],
    ["sets a cookie on a public answer", isPublic && "set-cookie" in headers],
    ["sets a cookie that others can read or use", cookies.some((cookie) => !isGuarded(cookie))],
    ["lets the path add a header", "x-injected" in headers],
    ["sends the visitor to another site", leavesTheSite(headers.location)],
    ["puts an untrusted host in the page", !request.path.includes("evil") && all.includes("evil.example")],
    ["shows an internal error", all.includes("INTERNAL-DETAIL") || all.includes(import.meta.dir)],
    ["fails with a server error", status >= 500 && !/boom|500|failed/i.test(asciiDecoded(request.path))],
    ["announces a wrong length", answer.hasWrongLength],
    ["answers HEAD with a body", request.method === "HEAD" && body !== ""],
  ];
  return checks.filter(([, isBroken]) => isBroken).map(([promise]) => promise);
}

/** A host name or an IPv6 address in brackets, and a port from 1 to 65535 if there is a colon. */
function isAuthority(text: string): boolean {
  const match = /^(?:(?:[\w.~!$&'()*+;=-]|%[\da-f]{2})+|\[[\da-f:.]+\])(?::(\d+))?$/i.exec(text);
  const port = Number(match?.[1] ?? 80);
  return match !== null && port > 0 && port < 65536;
}

/**
 * A character that must be percent-encoded in a request, a percent sign that encodes nothing, or what is neither a path
 * nor a full URL with a real host.
 */
const isMalformed = (target: string): boolean =>
  /[^!$&-;=?-Z_a-z~%[\]]|%(?![0-9a-f]{2})/i.test(target) ||
  (!target.startsWith("/") && !isAuthority(/^https?:\/\/([^/?]*)/i.exec(target)?.[1] ?? ""));

const METHODS_OF_BLOOD = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|QUERY)$/;

/**
 * Blood's HTTP parser refuses methods, targets and hosts that are not valid HTTP before the site sees them. No browser
 * sends those, so an empty, uncached refusal is as good as what start answers.
 */
function isEarlyRefusal(target: Target, request: WireRequest, { status, body, headers }: Answer): boolean {
  const { method, path } = request;
  const isInvalid =
    !METHODS_OF_BLOOD.test(method) || isMalformed(path) || !isAuthority(request.headers.Host ?? OWN_HOST);
  const isTunnel = method === "CONNECT" && path.includes(":") && isAuthority(path);
  return (
    target === "blood" &&
    isInvalid &&
    status === (isTunnel ? 405 : 400) &&
    body === "" &&
    headers["cache-control"] === "private, no-store" &&
    headers["x-content-type-options"] === "nosniff" &&
    !("x-request-id" in headers)
  );
}

/** `start` leaves the type of a text made with `new Response("text")` out of a HEAD answer. A function names it, as in GET. */
function onlyNamesTheTextType(target: Target, { method }: WireRequest, expected: Answer, answer: Answer): boolean {
  if (target !== "vercel" || method !== "HEAD") return false;
  const headers = { "content-type": "text/plain;charset=utf-8", ...expected.headers };
  return Bun.deepEquals(answer, { ...expected, headers });
}

type Deployment = { servers: Server[]; base: string; guardsPages: boolean };

/** Everything wrong with the answers to one request, on any target. */
async function findProblems({ servers, base, guardsPages }: Deployment, request: WireRequest): Promise<string[]> {
  const isForeignChange = !/^(GET|HEAD|OPTIONS)$/.test(request.method) && comesFromAnotherSite(request);
  const before = isForeignChange ? await Promise.all(servers.map((server) => changesOn(server, base))) : [];
  const answers = await Promise.all(servers.map((server) => send(server, request)));
  const problems = answers.flatMap((answer, i) =>
    brokenPromises(request, answer, guardsPages).map((promise) => `${servers[i]!.target} ${promise}`),
  );
  if (isForeignChange) {
    const after = await Promise.all(servers.map((server) => changesOn(server, base)));
    after.forEach((count, i) => {
      if (count !== before[i]) problems.push(`${servers[i]!.target} lets another site change data`);
    });
  }
  const [expected, ...others] = answers;
  others.forEach((answer, i) => {
    const { target } = servers[i + 1]!;
    if (Bun.deepEquals(answer, expected) || isEarlyRefusal(target, request, answer)) return;
    if (onlyNamesTheTextType(target, request, expected!, answer)) return;
    problems.push(`${target} differs from start:\n${difference(expected!, answer)}`);
  });
  return problems;
}

function difference(expected: Answer, actual: Answer): string {
  const lines: string[] = [];
  const add = (name: string, left: unknown, right: unknown) => {
    if (left !== right)
      lines.push(`    ${name}: ${JSON.stringify(left)?.slice(0, 300)} vs ${JSON.stringify(right)?.slice(0, 300)}`);
  };
  add("status", expected.status, actual.status);
  add("body", expected.body, actual.body);
  for (const name of new Set([...Object.keys(expected.headers), ...Object.keys(actual.headers)])) {
    add(name, expected.headers[name], actual.headers[name]);
  }
  return lines.join("\n");
}

describe.each(Object.keys(SITES))("every target answers alike and keeps its promises: %s site", (name) => {
  const base = name === "mounted" ? "/app" : "";
  const site: Deployment = { servers: [], base, guardsPages: name !== "plain" };
  // The mounted site has its pages without the last slash, and with it only a redirect to them.
  const paths = base ? [...new Set([...PATHS, ...PATHS.map((path) => path.replace(/(.)\/$/, "$1"))])] : PATHS;
  let root: string;

  beforeAll(async () => {
    root = await mkProject(`t1-${name}`, { ...FILES, "site.tsx": SITES[name]! });
    site.servers = await serveEverywhere(root);
  }, 120_000);

  afterAll(async () => {
    for (const server of site.servers) server.process.kill("SIGKILL");
    await Promise.all(site.servers.map((server) => server.process.exited));
  });

  test("the plain requests every site gets", async () => {
    const problems: string[] = [];
    const usual = { Host: OWN_HOST, Cookie: "who=visitor-1", Origin: `https://${OWN_HOST}` };
    const kinds: [name: string, method: string, headers: Record<string, string>][] = [
      ["GET", "GET", usual],
      ["HEAD", "HEAD", usual],
      ["POST", "POST", usual],
      ["GET of a page the browser already has", "GET", { ...usual, "If-None-Match": "*" }],
      ["HEAD of a page the browser already has", "HEAD", { ...usual, "If-None-Match": "*" }],
    ];
    for (const path of paths) {
      for (const [name, method, headers] of kinds) {
        const found = await findProblems(site, { method, path: base + path, headers });
        problems.push(...found.map((problem) => `${name} ${base}${path}: ${problem}`));
      }
    }
    expect(problems.join("\n")).toBe("");
  }, 60_000);

  test("no target hands out the key that signs the result of a form", async () => {
    const { buildKey } = await Bun.file(join(root, "dist/.bloodjet")).json();
    expect(buildKey.length).toBeGreaterThan(20);

    const files = scanFiles("**/*", { cwd: root, dot: true }).filter((file) => !file.startsWith("node_modules/"));
    const holders: string[] = [];
    for (const file of files) if ((await Bun.file(join(root, file)).text()).includes(buildKey)) holders.push(file);
    expect(holders.sort()).toEqual([
      ".bloodjet-cache/build/build-key.json",
      ".bloodjet/docker/dist/.bloodjet",
      ".vercel/output/functions/index.func/_dist/.bloodjet",
      IS_WIN ? "app.exe" : "app",
      "dist/.bloodjet",
    ]);

    for (const server of site.servers) {
      expect(await changesOn(server, base), server.target).toContain("count");
      for (const path of [
        "/.bloodjet",
        "/%2ebloodjet",
        "/_dist/.bloodjet",
        "/dist/.bloodjet",
        "/.bloodjet/",
        "/a/../.bloodjet",
      ]) {
        const answer = await send(server, { method: "GET", path: base + path, headers: { Host: OWN_HOST } });
        expect(answer.body, `${server.target} ${path}`).not.toContain(buildKey);
      }
    }
  });

  test("members see the private page on every target", async () => {
    for (const server of site.servers) {
      const headers = { Host: OWN_HOST, Cookie: "member=yes" };
      const { body } = await send(server, {
        method: "GET",
        path: base ? `${base}/private/live` : "/private/live/",
        headers,
      });
      expect(body, server.target).toContain(PRIVATE_TEXT);
    }
  });

  test.each<[name: string, sent: Record<string, string>, named?: string]>([
    ["one name", { Connection: "close, X-Hop" }],
    ["any capitals, spaces and empty items", { Connection: " ,cLoSe,,\tx-HOP , " }],
    ["a repeated Connection header", { Connection: "X-Hop", connection: "close" }],
    ["a repeated named header", { Connection: "close, x-hop", "X-HOP": "again" }, "x-hop=1, again"],
    ["a cookie", { Connection: "close, X-Hop, Cookie" }],
    [
      "headers that always belong to the connection",
      {
        Connection: "close, x-hop",
        "Keep-Alive": "timeout=5",
        TE: "trailers",
        "Proxy-Authorization": "x",
        "proxy-status": "x",
        Proxy: "x",
      },
    ],
  ])(
    "site code receives what Connection names, and not Connection itself: %s",
    async (_name, sent, named = "x-hop=1") => {
      const headers = { Host: OWN_HOST, Cookie: "who=visitor-1", "X-Hop": "1", "X-Kept": "2", ...sent };
      const get = `cookie=who=visitor-1&${named}&x-kept=2`;
      const post = ["content-length=3", ...get.split("&")].sort().join("&");
      const slash = base ? "" : "/";
      for (const server of site.servers) {
        for (const [method, path, expected] of [
          ["GET", "/api/received", get],
          ["GET", "/hook/received", get],
          ["GET", `/received${slash}`, get],
          ["POST", "/api/received", `${post} body:a=1`],
        ] as const) {
          const body = method === "POST" ? "a=1" : undefined;
          const answer = await send(server, { method, path: base + path, headers, body });
          const where = `${server.target} ${method} ${path}`;
          expect(answer.body.replaceAll("&amp;", "&"), where).toContain(expected);
          expect(answer.body, where).not.toContain("connection=");
          if (name !== "plain")
            expect(answer.headers["x-middleware-received"], where).toBe(method === "POST" ? post : get);
        }
      }
    },
  );

  test.each(["with its length", "in chunks"])(
    "refuses more than 10 MB sent %s, except where the action takes more",
    async (how) => {
      const MB = 1024 * 1024;
      const slash = base ? "" : "/";
      const sendTo = async ({ port }: Server, path: string, size: number) => {
        const form = new FormData();
        form.set("a", "1");
        form.set("file", new File([new Uint8Array(size * MB)], "a.bin"));
        const { body, headers } = new Response(form);
        const answer = await fetch(`http://127.0.0.1:${port}${base}${path}`, {
          method: "POST",
          headers: {
            Host: OWN_HOST,
            Origin: `https://${OWN_HOST}`,
            Accept: "text/html",
            "Content-Type": headers.get("content-type")!,
          },
          body: how === "in chunks" ? body : await new Response(body).blob(),
          redirect: "manual",
        });
        const title = /<title>([^<]*)/.exec(await answer.text())?.[1];
        return `${answer.status} ${title ?? ""}`.trim();
      };
      await Promise.all(
        site.servers.map(async (server) => {
          const before = Number(JSON.parse(await changesOn(server, base)).count);
          const answers = {
            endpoint: await sendTo(server, "/api/received", 11),
            action: await sendTo(server, `/form${slash}`, 11),
            ownCode: await sendTo(server, `/raw-form${slash}`, 11),
            largerLimit: await sendTo(server, `/large-form${slash}`, 11),
            overLargerLimit: await sendTo(server, `/large-form${slash}`, 13),
            saved: Number(JSON.parse(await changesOn(server, base)).count) - before,
          };
          expect({ target: server.target, ...answers }).toEqual({
            target: server.target,
            endpoint: "413 Too large (max. 10 MB)",
            action: "413 Too large (max. 10 MB)",
            ownCode: "413 Too large (max. 10 MB)",
            largerLimit: "303",
            overLargerLimit: "413 Too large (max. 12 MB)",
            saved: 11 * MB,
          });
        }),
      );
    },
    60_000,
  );

  test.each(testSeeds())(
    `${REQUESTS_PER_SEED} generated requests, BLOODJET_SEED=%d`,
    async (seed) => {
      const rand = mulberry32(seed);
      // Otherwise what Blood alone refuses would make a page on every other target, and only Blood would still have to.
      for (const path of paths) {
        await findProblems(site, { method: "GET", path: base + path, headers: { Host: OWN_HOST } });
      }
      for (let i = 0; i < REQUESTS_PER_SEED; i++) {
        const request = randomRequest(rand, paths, OWN_HOST);
        if (rand() < 0.9) request.path = request.path.replace(/^\//, `${base}/`);
        const cookies = [
          `who=visitor-${i}`,
          ...(rand() < 0.1 ? ["member=yes"] : []),
          ...(rand() < 0.1 ? ["bj_locale=ar"] : []),
        ];
        if (rand() < 0.6) request.headers.Cookie = cookies.join("; ");
        const problems = await findProblems(site, request);
        if (!problems.length) continue;
        const smallest = await smallestCase(
          request,
          simplerRequests,
          async (candidate) => (await findProblems(site, candidate)).length > 0,
        );
        const smallestProblems = await findProblems(site, smallest);
        throw new Error(
          `BLOODJET_SEED=${seed} request ${i}: ${JSON.stringify(smallest)}\n  ${(smallestProblems.length ? smallestProblems : problems).join("\n  ")}`,
        );
      }
    },
    120_000,
  );
});

/**
 * Bloodjet leaves a visitor's contexts by going back to the ones it had when it loaded. So on every target it must load
 * before the first request, also in each worker, of which Linux has two here.
 */
test("no target makes a page for everybody inside the context of its first visitor", async () => {
  const root = await mkProject("t1-first-visitor", {
    "public/hello.txt": "hello\n",
    "visitors.ts": `import { AsyncLocalStorage } from "node:async_hooks";
      export const visitors = new AsyncLocalStorage<string>();`,
    "site.tsx": `
      import { visitors } from "./visitors";
      const page = (path, rest) => ({
        path, meta: { title: path }, render: () => <main>made for:{visitors.getStore() ?? "nobody"}</main>, ...rest,
      });
      export default { visitor: null,
        origin: "https://${OWN_HOST}",
        middleware: (req, ctx, next) => visitors.run(ctx.cookies.get("who") ?? "the first request", next),
        pages: [
          { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
          { path: "/about/", meta: { title: "About" }, body: <main>About</main> },
          page("/live/"),
          page("/shared/[id]/", { revalidate: 600 }),
        ],
      };`,
  });
  const servers = await serveEverywhere(root, { workers: 2 });
  try {
    const ids = Array.from({ length: 20 }, (_, i) => i);
    for (const server of servers) {
      const madeFor = async (path: string, i: number) => {
        const headers = { Host: OWN_HOST, Cookie: `who=visitor-${i}` };
        return /made for:([\w -]+)/.exec((await send(server, { method: "GET", path, headers })).body)?.[1];
      };
      expect(await madeFor("/live/", 1), server.target).toBe("visitor-1");
      const answers = await Promise.all(ids.map((i) => madeFor(`/shared/${i}/`, i)));
      expect(new Set(answers), server.target).toEqual(new Set(["nobody"]));
    }
  } finally {
    for (const server of servers) server.process.kill("SIGKILL");
    await Promise.all(servers.map((server) => server.process.exited));
  }
}, 120_000);

/**
 * A server leaves out the steps that its settings give nothing to do. So every combination of the settings that add or
 * remove a step is served here, and each must keep every protection.
 */
const BUILD_SETTINGS = ["basePath", "csp", "navigation"] as const;
const START_SETTINGS = ["redirects", "rewrites", "headers", "middleware", "realtime", "trustProxy"] as const;
type Setting = (typeof BUILD_SETTINGS)[number] | (typeof START_SETTINGS)[number] | "images";

const BODY_LIMIT = 1000;
const SERVERS_AT_ONCE = 8;

const COMBINED_SITE = `
  import { createRealtime } from "bloodjet/realtime";
  import { received } from "./received";
  const on = (name, value) => (Bun.env.SETTINGS.split(",").includes(name) ? { [name]: value } : {});
  const page = (path, render) => ({ path, meta: { title: path }, render });
  export default { visitor: null,
    origin: "https://${OWN_HOST}",
    preview: false,
    limits: { body: ${BODY_LIMIT} },
    ...on("basePath", "/app"),
    ...on("csp", true),
    ...on("navigation", true),
    ...on("trustProxy", 1),
    ...on("realtime", createRealtime()),
    ...on("images", { remoteOrigins: ["https://pictures.example"] }),
    ...on("redirects", [
      { from: "/old/", to: "/private/" },
      { from: "/shared/", to: "/live/", when: { cookies: { beta: "1" } } },
    ]),
    ...on("rewrites", [
      { from: "/hidden/", to: "/private/" },
      { from: "/outside/", to: "/private" },
      { from: "/shared/", to: "/live/", when: { headers: { "x-beta": "1" } } },
    ]),
    ...on("headers", [
      { match: "/live/", set: { "X-Rule": "yes" } },
      { match: "/live/", set: { "X-Embed": "yes" }, when: { query: { embed: "1" } } },
    ]),
    ...on("middleware", {
      match: ["/private", "/_bloodjet/rt"],
      handle: (req, ctx, next) =>
        new URL(req.url).pathname.includes("private") && ctx.cookies.get("member") !== "yes"
          ? new Response("Members only", { status: 401 })
          : next(),
    }),
    pages: [
      { path: "/", meta: { title: "Home" }, body: <main>Home</main> },
      { path: "/private/", meta: { title: "Private" }, body: <main>${PRIVATE_TEXT}</main> },
      page("/private/live/", () => <main>${PRIVATE_TEXT}</main>),
      page("/live/", (ctx) => <main>who:{ctx.cookies.get("who") ?? "nobody"}</main>),
      page("/ip/", (ctx) => <main>ip:{ctx.client.ip}</main>),
      page("/received/", (ctx) => <main>{received(ctx.request)}</main>),
      page("/boom/", () => { throw new Error("INTERNAL-DETAIL"); }),
      { ...page("/shared/", () => <main>For everyone</main>), revalidate: 600 },
    ],
  };`;

function everyCombination(settings: readonly Setting[]): Setting[][] {
  let combinations: Setting[][] = [[]];
  for (const setting of settings) combinations = combinations.flatMap((on) => [on, [...on, setting]]);
  return combinations;
}

type Settings = ReadonlySet<Setting>;
const always = () => true;
const hasRules = (on: Settings) => on.has("redirects") || on.has("rewrites") || on.has("headers");
const servesOpenFiles = (on: Settings) =>
  !hasRules(on) && !(["basePath", "csp", "middleware", "realtime"] as const).some((setting) => on.has(setting));

/** The steps in the order that keeps every protection, and the settings that need them. Written here a second time. */
const STEPS: Record<"arrival" | "answer" | "reply", [step: string, isNeeded: (on: Settings) => boolean][]> = {
  arrival: [
    ["removeBasePath", (on) => on.has("basePath")],
    ["answerHealth", always],
    ["checkBuild", (on) => on.has("navigation")],
    ["limitBody", always],
    ["answerOpenFile", servesOpenFiles],
    ["readHost", hasRules],
    ["findRedirect", (on) => on.has("redirects")],
    ["findRewrite", (on) => on.has("rewrites")],
    // After the rewrites, for the same reason as below, and before middleware, which would run twice.
    ["bringFormCookie", always],
    ["checkHeaderRules", (on) => on.has("headers")],
    // After the rewrites, which decide whether one of our pages answers, and before middleware gets the request.
    ["takeSoftNavigation", (on) => on.has("csp") && on.has("navigation")],
    ["chooseMiddleware", (on) => on.has("middleware")],
    // After the choice, which says whether the site may refuse this page to somebody.
    ["refusePrefetch", always],
  ],
  answer: [
    ["redirectToBasePath", (on) => on.has("basePath")],
    ["answerFromRules", hasRules],
    ["hideManifest", always],
    ["connectRealtime", (on) => on.has("realtime")],
    ["answerImage", (on) => on.has("images")],
    ["answerRoute", always],
    ["redirectToMarkdown", always],
    ["redirectToSlash", always],
    ["refuseMethod", always],
    ["answerMissing", always],
  ],
  reply: [
    ["restorePageMark", (on) => on.has("middleware")],
    ["addHeaderRules", (on) => on.has("headers")],
    ["answerSoftNavigation", (on) => on.has("navigation")],
    ["answerFormRedirect", always],
  ],
};

/** Only a step that answers may end the first two groups early. A reply passes every step of its group. */
function misplacedSteps(log: string[], on: Settings): string[] {
  if (!log.includes("STEP answerMissing")) return ["never got to the last step"];
  const namesOf = (group: keyof typeof STEPS) => STEPS[group].filter(([, needs]) => needs(on)).map(([name]) => name);
  const reply = namesOf("reply");
  const groups = [namesOf("arrival"), namesOf("answer"), reply];

  const problems = new Set<string>();
  let expected: string[] = [];
  let isLeftToNext = false;
  const checkEnd = () => {
    if (isLeftToNext && expected.length) problems.add(`leaves out the step ${expected[0]}`);
  };
  for (const line of log) {
    if (line === "NEXT") isLeftToNext = true;
    if (!line.startsWith("STEP ")) continue;
    const name = line.slice(5);
    // The first step of a group starts it: for a new request, or for a page behind middleware.
    const started = groups.find((group) => group[0] === name);
    if (started) {
      checkEnd();
      expected = [...started];
    }
    const next = expected.shift();
    if (next !== name) problems.add(`takes the step ${name} where ${next ?? "no step"} belongs`);
    isLeftToNext = reply.includes(name);
  }
  checkEnd();
  return [...problems];
}

/** What a server with these settings does wrong. Every sentence says what a visitor would see. */
async function missingProtections(port: number, on: Settings): Promise<string[]> {
  const base = on.has("basePath") ? "/app" : "";
  const problems: string[] = [];
  const check = (isKept: boolean, problem: string) => {
    if (!isKept) problems.push(problem);
  };
  const ask = async (path: string, headers: Record<string, string> = {}, method = "GET", body?: string) => {
    const answer = toAnswer(await rawHttpRequest(port, method, path, { Host: OWN_HOST, ...headers }, body), false);
    const request = { method, path, headers, body };
    for (const problem of brokenPromises(request, answer, on.has("middleware"))) check(false, `${path} ${problem}`);
    check(answer.headers["x-content-type-options"] === "nosniff", `${path} lets the browser guess the type`);
    const isHtml = answer.headers["content-type"]?.includes("html");
    if (on.has("csp") && isHtml) check("content-security-policy" in answer.headers, `${path} has no CSP`);
    return answer;
  };
  const isPrivate = ({ headers }: Answer) => headers["cache-control"] === "private, no-store";
  const count = async () => (await ask(`${base}/api/count`)).body;

  for (const headers of [{ Host: "a b" }, { Host: "own.example@evil" }] as Record<string, string>[]) {
    check((await ask(`${base}/live/`, headers)).status === 400, `accepts the host ${headers.Host}`);
  }
  check((await ask(`${base}/live/..%2fprivate/`)).status === 400, "accepts a path with a hidden slash");
  if (base) check((await ask("/live/")).status === 404, "answers outside its base path");

  const live = await ask(`${base}/live/`, { Cookie: "who=visitor-1" });
  check(live.body.includes("who:visitor-1"), "does not show a visitor their own page");
  check(isPrivate(live), "lets a cache store a visitor's page");
  check(isPrivate(await ask(`${base}/live/`)), "lets a cache store a live page");
  if (on.has("headers")) check(live.headers["x-rule"] === "yes", "forgets a header rule");
  check((await ask(`${base}/live/`, {}, "HEAD")).status === 200, "does not answer HEAD");

  for (const headers of [{ Cookie: "beta=1" }, { "X-Beta": "1" }] as Record<string, string>[]) {
    const byRule = on.has("Cookie" in headers ? "redirects" : "rewrites");
    if (byRule) check(isPrivate(await ask(`${base}/shared/`, headers)), "lets a cache store what a rule chose");
  }

  const guarded = ["/private/", "/private", "/private.md", "/%70rivate/", "/private/live/", "/private/live.md"];
  for (const path of [...guarded, "/hidden/", "/outside/", "/old/"]) {
    await ask(base + path);
    await ask(base + path, {}, "HEAD");
  }
  if (on.has("middleware")) {
    check((await ask(`${base}/private/`)).status === 401, "skips the middleware");
    check(isPrivate(await ask(`${base}/private/`, { Cookie: "member=yes" })), "lets a cache store a members page");
  }
  const member = await ask(`${base}/private/live/`, { Cookie: "member=yes" });
  check(member.body.includes(PRIVATE_TEXT), "does not let members in");
  if (on.has("rewrites")) {
    const hidden = await ask(`${base}/hidden/`, { Cookie: "member=yes" });
    check(hidden.body.includes(PRIVATE_TEXT), "forgets a rewrite");
  }
  if (on.has("redirects")) {
    check((await ask(`${base}/old/`)).headers.location === `${base}/private/`, "forgets a redirect");
  }

  const before = await count();
  const fromElsewhere = { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" };
  check((await ask(`${base}/api/changes`, fromElsewhere, "POST")).status === 403, "accepts a post from another site");
  const large = "a".repeat(BODY_LIMIT + 1);
  const own = { Origin: `https://${OWN_HOST}` };
  check((await ask(`${base}/api/received`, own, "POST", large)).status === 413, "accepts a body over the limit");
  check((await count()) === before, "lets another site change data");
  const chunked = await fetch(`http://127.0.0.1:${port}${base}/api/received`, {
    method: "POST",
    headers: { Host: OWN_HOST, ...own },
    body: new Blob([large]).stream(),
  });
  check(chunked.status === 413, "accepts a body over the limit that does not say its length");

  const forwarded = await ask(`${base}/ip/`, { "X-Forwarded-For": "203.0.113.7" });
  const address = on.has("trustProxy") ? "203.0.113.7" : "127.0.0.1";
  check(forwarded.body.includes(`ip:${address}`), `does not give the site the address ${address}`);
  const received = await ask(`${base}/received/`, { Connection: "close, X-Hop", "X-Hop": "1", TE: "trailers" });
  check(received.body.includes("x-hop=1"), "lets a visitor take away a header");
  check(!/connection=|te=/.test(received.body), "gives the site a header meant for the connection");
  check((await ask(`${base}/boom/`)).status === 500, "hides that a page failed");
  await ask(`${base}/letter`);
  check((await ask(`${base}/missing/`)).status === 404, "finds a page that is not there");

  const picture = await ask(`${base}/_bloodjet/image?src=https%3A%2F%2Fevil.example%2Fa.png&w=320`);
  check(picture.status === (on.has("images") ? 403 : 404), `answers ${picture.status} for a picture of another site`);

  const socketPath = `${base}/_bloodjet/rt`;
  const upgrade = {
    Upgrade: "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  };
  const foreignSocket = await ask(socketPath, { ...upgrade, ...fromElsewhere, Connection: "Upgrade, close" });
  check(foreignSocket.status === (on.has("realtime") ? 403 : 404), "opens a socket for another site");
  if (on.has("realtime")) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${socketPath}`, {
      headers: { Host: OWN_HOST, ...own },
    } as never);
    const isOpen = await new Promise((resolve) => {
      socket.onopen = () => resolve(true);
      socket.onerror = () => resolve(false);
    });
    socket.close();
    check(Boolean(isOpen), "opens no socket for its own page");
  }
  return problems;
}

const BUILDS = everyCombination(BUILD_SETTINGS).map((built) => ({ built, name: built.join(", ") || "no settings" }));

async function buildCombined(built: Setting[]): Promise<string> {
  const root = await mkProject("t1-combined", { ...FILES, "site.tsx": COMBINED_SITE });
  // Added later, middleware asks for a new build. One that is taken away doesn't.
  await run([process.execPath, CLI, "build", "."], root, { SETTINGS: [...built, "middleware"].join() });
  return root;
}

async function problemsWith(root: string, settings: Setting[]): Promise<string[]> {
  const on = new Set(settings);
  const port = freePort();
  const env = { ...process.env, NODE_ENV: "production", HOST: "127.0.0.1", WORKERS: "", PORT: String(port) };
  const server = Bun.spawn([process.execPath, "--preload", RECORD_STEPS, CLI, "start", "."], {
    cwd: root,
    env: { ...env, SETTINGS: settings.join() },
    stdout: "ignore",
    stderr: "pipe",
  });
  const problems: string[] = [];
  try {
    await waitUntilReady(server, port, "/");
    problems.push(...(await missingProtections(port, on)));
  } finally {
    server.kill("SIGKILL");
  }
  const log = (await Bun.readableStreamToText(server.stderr)).split("\n");
  problems.push(...misplacedSteps(log, on), ...log.filter((line) => line.includes("TypeError")));
  return problems.map((problem) => `[${settings.join(", ")}] ${problem}`);
}

describe("no combination of settings loses a protection", () => {
  test.each(BUILDS)(
    "built with $name and started with every combination of the others",
    async ({ built }) => {
      const root = await buildCombined(built);
      const waiting = everyCombination(START_SETTINGS).map((started) => [...built, ...started] as Setting[]);
      const problems: string[] = [];
      const serveNext = async (): Promise<void> => {
        const settings = waiting.pop();
        if (!settings) return;
        problems.push(...(await problemsWith(root, settings)));
        return serveNext();
      };
      await Promise.all(Array.from({ length: SERVERS_AT_ONCE }, serveNext));
      expect(problems.join("\n")).toBe("");
    },
    120_000,
  );

  test("everything on, and pictures of other sites too", async () => {
    const root = await buildCombined([...BUILD_SETTINGS]);
    const problems = await problemsWith(root, [...BUILD_SETTINGS, ...START_SETTINGS, "images"]);
    expect(problems.join("\n")).toBe("");
  }, 30_000);
});

/**
 * The sites above are chosen by hand, so they miss what only two settings together get wrong. Here a seed chooses the
 * settings, and every kind of page has every outcome. BLOODJET_MIXES says how many seeds to try.
 */
const MIXED_SETTINGS = {
  basePath: `"/app"`,
  trailingSlash: `false`,
  csp: `true`,
  navigation: `true`,
  darkMode: `true`,
  inlineStyles: `false`,
  markdown: `{ userAgentDetection: true }`,
  headers: `[{ match: "/built/", set: { "X-Rule": "yes" } }, { match: "/:kind/fine", set: { "X-Kind": ":kind" } }]`,
  redirects: `[{ from: "/old/", to: "/built/" }, { from: "/user/:id", to: "/live/of/:id/" }]`,
  rewrites: `[{ from: "/hidden/", to: "/private/" }, { from: "/backend/*path", to: Bun.env.BACKEND + "/:path" }]`,
  trustProxy: `1`,
  middleware: `composeMiddleware(...[isOn("rateLimit") && limiter, isOn("members") && members.handle].filter(Boolean))`,
  observability: `{ silent: true, drain: ({ event }) => void log.push(event) }`,
  realtime: `createRealtime()`,
  images: `{ remoteOrigins: ["https://pictures.example"] }`,
  draftSecret: `"a secret of more than thirty-two characters"`,
} as const;
/** The two that are middleware, not settings of their own. */
const MIDDLEWARE = ["rateLimit", "members"] as const;
type MixedSetting = Exclude<keyof typeof MIXED_SETTINGS, "middleware"> | (typeof MIDDLEWARE)[number];
const CHOICES = [
  ...Object.keys(MIXED_SETTINGS).filter((name) => name !== "middleware"),
  ...MIDDLEWARE,
] as MixedSetting[];

/** A visitor who doesn't use them gets the same answer without them, except for the header they add. */
const EXTRAS: readonly MixedSetting[] = ["observability", "realtime", "images", "draftSecret"];
const withoutExtras = (on: ReadonlySet<MixedSetting>) => new Set([...on].filter((name) => !EXTRAS.includes(name)));
const ADDED_HEADER = "x-request-id";

const OUTCOMES = {
  fine: `<main style="color: red">Fine</main>`,
  missing: `notFound`,
  moved: `redirect("/built/")`,
  failed: `fail()`,
  late: `<main><Defer fallback={<i>wait</i>}>{async () => <b>later</b>}</Defer></main>`,
};

const MIXED_SITE = `
  import { Defer, notFound, redirect } from "bloodjet";
  import { composeMiddleware } from "bloodjet/server";
  import { rateLimit } from "bloodjet/ratelimit";
  import { createRealtime } from "bloodjet/realtime";
  import { log } from "./log";
  const isOn = (name) => Bun.env.SETTINGS.split(",").includes(name);
  const limiter = rateLimit({ limit: 1e6, window: "1h", name: "all" });
  const members = {
    handle: (req, ctx, next) =>
      /private/i.test(decodeURIComponent(new URL(req.url).pathname)) && ctx.cookies.get("member") !== "yes"
        ? new Response("Members only", { status: 401 })
        : next(),
  };
  const fail = () => { throw new Error("INTERNAL-DETAIL"); };
  const page = (path, rest) => ({ path: isOn("trailingSlash") ? path.replace(/(.)\\/$/, "$1") : path, meta: { title: path }, ...rest });
  export default {
    origin: "https://${OWN_HOST}",
    preview: false,
    style: "./style.css",
    ${Object.entries(MIXED_SETTINGS)
      .map(([name, value]) => {
        const isOn = name === "middleware" ? `isOn("rateLimit") || isOn("members")` : `isOn("${name}")`;
        return `...(${isOn} ? { ${name}: ${value} } : {}),`;
      })
      .join("\n    ")}
    visitor: null, pages: [
      page("/", { body: <main>Home</main> }),
      page("/built/", { body: ${OUTCOMES.fine} }),
      page("/private/", { body: <main>${PRIVATE_TEXT}</main> }),
      page("/private/live/", { render: () => <main>${PRIVATE_TEXT}</main> }),
      page("/who/", { render: ({ cookies }) => <main>who:{cookies.get("who") ?? "nobody"}</main> }),
      page("/form/", { render: () => <main><form method="post" /></main>, action: () => void log.changes++ }),
      ${Object.entries(OUTCOMES)
        .flatMap(([name, body]) => [
          `page("/live/${name}/", { render: () => ${body} }),`,
          `page("/shared/${name}/", { revalidate: 600, render: () => ${body} }),`,
        ])
        .join("\n      ")}
      page("/live/of/[id]/", { render: ({ params }) => <main>of:{params.id}</main> }),
      page("/shared/of/[id]/", { revalidate: 600, render: ({ params }) => <main>of:{params.id}</main> }),
    ],
  };`;

const MIXED_FILES = {
  "style.css": "main { margin: 0 }",
  "log.ts": `export const log = (globalThis.log ??= Object.assign([], { changes: 0 }));`,
  "site.tsx": MIXED_SITE,
  "public/hello.txt": "hello from public\n",
  "public/icon.svg": FILES["public/icon.svg"],
  "public/private/report.txt": PRIVATE_TEXT,
  "elsewhere/public/hello.txt": UNLISTED_TEXT,
  "api/log.ts": `import { log } from "../log";
    export const GET = (req) => Response.json(log.filter((event) => event.requestId === new URL(req.url).searchParams.get("id")));`,
  "api/count.ts": `import { log } from "../log";
    export const GET = () => Response.json({ count: log.changes });`,
  "api/changes.ts": `import { log } from "../log";
    export const GET = () => Response.json("changes");
    export const POST = () => (log.changes++, Response.json("changed"));`,
  "api/failed.ts": `export const GET = () => { throw new Error("INTERNAL-DETAIL"); };`,
  "api/public.ts": `export const GET = () => new Response("for everyone", { headers: { "Cache-Control": "public, max-age=300", ETag: '"1"' } });`,
};

const MIXED_PATHS = [
  "/",
  "/built/",
  "/private/",
  "/private/live/",
  "/private/report.txt",
  "/who/",
  "/form/",
  ...Object.keys(OUTCOMES).flatMap((name) => [`/live/${name}/`, `/shared/${name}/`]),
  ...["/live/of/7/", "/shared/of/7/", "/live/of/7.md", "/built.md", "/private.md", "/shared/fine.md"],
  ...["/hello.txt", "/icon.svg", "/absent/", "/absent.txt", "/old/", "/user/7", "/hidden/"],
  ...["/backend/page", "/backend/data", "/backend/failed"],
  ...["/api/changes", "/api/failed", "/api/public", "/api/absent"],
  ...["/sitemap.xml", "/robots.txt", "/llms.txt", "/_bloodjet/rt", "/_bloodjet/image?src=x&w=64", "/_bloodjet/absent"],
];

/**
 * Request lines and hosts that no browser sends. Each reaches the site as the address it names, or not at all. The last
 * two are of usual visitors, who would get what an odd one had left in a page that is kept for everybody.
 */
function oddRequests(guarded: string, shared: string): WireRequest[] {
  const own = { Host: OWN_HOST };
  const get = (path: string, headers: Record<string, string> = own): WireRequest => ({ method: "GET", path, headers });
  const noHost = ["http:/%2fevil.example/", "http:/evil.example", "http:evil.example", "http:", "ftp://evil.example"];
  const oddHost = [
    "http://",
    "http://evil.example%2f",
    "http://evil.example:99999",
    "http://[::1",
    "HTTP://evil.example",
  ];
  const starts = [
    ...noHost,
    ...oddHost,
    "https://a:b@evil.example",
    "evil.example",
    "/",
    "/%2f",
    "/.",
    "/built/%2e%2e",
    "/\\",
  ];
  const hosts = ["", "a b", `a${guarded}`, "a%2fb", "x@y", "a?b", "a#b", "a,b", "[::1", "127.1", `${OWN_HOST}:99999`];
  const methods = ["OPTIONS", "CONNECT", "TRACE", "BREW", "get", "PROPFIND", "QUERY"];
  return [
    ...["*", "?x", "http://?x", "http://evil.example", guarded.replace("p", "%70"), guarded.replace("p", "%2570")].map(
      (path) => get(path),
    ),
    ...starts.flatMap((start) => [get(start + guarded), get(`${start}${shared}?evil.example#x`)]),
    ...hosts.flatMap((Host) => [get(guarded, { Host }), get(shared, { Host })]),
    ...methods.flatMap((method) =>
      ["*", "evil.example:443", guarded, `http://evil.example${guarded}`].map((path) => ({
        method,
        path,
        headers: own,
      })),
    ),
    get(shared),
    get(guarded),
  ];
}

/** The server of somebody else behind the rewrite. It sends none of the headers that Bloodjet promises. */
function serveBackend() {
  const state = { changes: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") state.changes++;
      const { pathname } = new URL(req.url);
      if (pathname === "/data")
        return Response.json({ from: "backend" }, { headers: { "X-Content-Type-Options": "off" } });
      return new Response(`<main>${FOREIGN_TEXT}</main>`, {
        status: pathname === "/failed" ? 500 : 200,
        headers: { "Content-Type": "text/html" },
      });
    },
  });
  return { state, server };
}

/** Whether the policy of the answer lets the browser use every style and script that is written in the page. */
function blockedInline({ body, headers }: Answer): string[] {
  const policy = headers["content-security-policy"] ?? "";
  const isAllowed = (attributes: string, text: string) =>
    (attributes.includes('nonce="NONCE"') && policy.includes("'nonce-NONCE'")) || policy.includes(cspSha256(text));
  return [...body.matchAll(/<(style|script)\b([^>]*)>([\s\S]*?)<\/\1>/g)]
    .filter(
      ([, , attributes = "", text = ""]) =>
        text && !/ src=|type="application\/(ld\+)?json"/.test(attributes) && !isAllowed(attributes, text),
    )
    .map(([, tag, , text = ""]) => `${tag} ${text.slice(0, 60)}`);
}

type LogEvent = { status?: number; method?: string; path?: string; route?: string };
type Mix = Deployment & { on: ReadonlySet<MixedSetting>; backend: { changes: number } };

function brokenMixPromises(request: WireRequest, answer: Answer, { on, guardsPages }: Mix): string[] {
  const { status, headers } = answer;
  const isHtml = (headers["content-type"] ?? "").includes("html");
  const isBackend = answer.body.includes(FOREIGN_TEXT);
  const problems = brokenPromises(request, answer, guardsPages);
  if (headers["x-content-type-options"] !== "nosniff") problems.push("lets the browser guess the type");
  if (on.has("csp") && status !== 304 && !("content-security-policy" in headers) && isHtml) problems.push("has no CSP");
  if (on.has("csp") && isHtml && !isBackend) {
    problems.push(...blockedInline(answer).map((inline) => `blocks its own ${inline}`));
  }
  if (on.has("observability") && !headers["x-request-id"]) problems.push("gives no request id");
  return problems;
}

/**
 * Has nothing of ours. What it refuses reaches no site, because Bun can't read the request. Bun has no hook for that, so
 * nobody can log it or add a header.
 */
const bareBun = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => new Response(null, { headers: { "X-Reached": "yes" } }),
});
afterAll(() => bareBun.stop(true));

/** What Bun itself answers to a request that no site ever sees. */
async function refusalOfBun(request: WireRequest): Promise<Answer | undefined> {
  const answer = await send({ target: "start", port: bareBun.port! }, request);
  return "x-reached" in answer.headers ? undefined : answer;
}

const loggedEvents = async (server: Server, { base }: Mix, request: WireRequest): Promise<LogEvent[]> =>
  JSON.parse(await askTest(server, `${base}/api/log?id=${request.headers["X-Request-Id"]}`));

/** Every request is in the log once, with what the visitor got and nothing that says who they are or what they wrote. */
async function logProblems(server: Server, mix: Mix, request: WireRequest, answer: Answer): Promise<string[]> {
  let events = await loggedEvents(server, mix, request);
  for (let tries = 0; !events.length && tries < 20; tries++) {
    await Bun.sleep(10);
    events = await loggedEvents(server, mix, request);
  }
  if (events.length !== 1) return [`logs the request ${events.length} times`];
  const [event] = events;
  const { "X-Request-Id": _, ...sent } = request.headers;
  const isPersonal = ([name]: [string, string]) => /forwarded|cookie|agent/i.test(name);
  const mustStayOut = [
    "127.0.0.1",
    ...Object.entries(sent)
      .filter(isPersonal)
      .map(([, value]) => value),
  ];
  const problems: string[] = [];
  if (event!.status !== answer.status) problems.push(`logs the status ${event!.status} for ${answer.status}`);
  if (event!.method !== request.method) problems.push(`logs the method ${event!.method} for ${request.method}`);
  const text = JSON.stringify(event);
  // In dev the log has the address, where the visitor may have written the same.
  const isAsked = (part: string) => server.target === "dev" && request.path.includes(part);
  const logged = mustStayOut.filter((part) => part && text.includes(part) && !isAsked(part));
  problems.push(...logged.map((part) => `logs ${part}`));
  if (server.target !== "dev" && event!.path !== (event!.route ?? ""))
    problems.push(`logs the address ${event!.path} instead of its route`);
  return problems;
}

/** What has to be the same. In dev a page also holds the dev tools and is never stored. */
function comparable(target: Target, { status, body, headers }: Answer): unknown {
  if (target === "dev") return [status, headers.location, headers.allow, headers["content-type"]];
  const isAdded = (name: string) => target === WITHOUT_EXTRAS && name === ADDED_HEADER;
  return [status, body, Object.fromEntries(Object.entries(headers).filter(([name]) => !isAdded(name)))];
}

/** Where the extras may change an answer: at their own addresses, and in errors, which observability answers with JSON. */
const mayDifferWithExtras = ({ path }: WireRequest, { status }: Answer) =>
  status >= 500 || /_bloodjet[\\/]/.test(asciiDecoded(path));

/** Dev refuses a host that isn't its own and a malformed address before anything of the site runs. */
const isRefusedByDev = (target: Target, request: WireRequest, { status }: Answer): boolean =>
  target === "dev" && (status === 400 || (status === 403 && request.headers.Host !== OWN_HOST));

/** Dev shows the developer the error, or which origin to allow, where start shows the page for errors. */
const isExplainedByDev = (target: Target, { status }: Answer) => target === "dev" && (status >= 500 || status === 403);

/**
 * Dev never compresses, so it refuses nobody who wants only that. It also reads which part of a file somebody wants, where
 * start sends all of what it has compressed.
 */
const isFromNotCompressing = (target: Target, expected: Answer, answer: Answer) =>
  target === "dev" &&
  (expected.status === 406 ||
    ([206, 416].includes(answer.status) && expected.status === 200 && "content-encoding" in expected.headers));

/** What dev tells only the developer: the details of an error, and which address it refused. */
const DEV_MAY = ["shows an internal error", "puts an untrusted host in the page"];

let probes = 0;

async function findMixProblems(mix: Mix, wanted: WireRequest): Promise<string[]> {
  const { base, on, backend } = mix;
  // Dev is a site of its own over http, where this is no other website.
  const isOwnInDev = wanted.headers.Origin === `http://${OWN_HOST}`;
  const servers = mix.servers.filter(({ target }) => target !== "dev" || !isOwnInDev);
  const request = { ...wanted, headers: { ...wanted.headers, "X-Request-Id": `probe-${++probes}` } };
  const isForeignChange = !/^(GET|HEAD|OPTIONS)$/.test(request.method) && comesFromAnotherSite(request);
  const countChanges = async () =>
    isForeignChange ? [backend.changes, ...(await Promise.all(servers.map((server) => changesOn(server, base))))] : [];

  const before = await countChanges();
  const answers = await Promise.all(servers.map((server) => send(server, request)));
  const after = await countChanges();

  const [expected] = answers as [Answer];
  const refusal = await refusalOfBun(request);
  const problems = servers.map(async (server, i) => {
    const { target } = server;
    const answer = answers[i]!;
    const isEarly = isEarlyRefusal(target, request, answer);
    if (refusal || isEarly) {
      const isSeen =
        on.has("observability") && target !== WITHOUT_EXTRAS && (await loggedEvents(server, mix, request)).length;
      if (isSeen) return [`${target} lets the site see what was refused before it`];
      return isEarly || Bun.deepEquals(answer, refusal)
        ? []
        : [`${target} differs from Bun:\n${difference(refusal!, answer)}`];
    }
    if (isRefusedByDev(target, request, answer)) return [];
    const hasExtras = target !== WITHOUT_EXTRAS;
    const found = brokenMixPromises(request, answer, hasExtras ? mix : { ...mix, on: withoutExtras(on) });
    if (hasExtras && on.has("observability")) found.push(...(await logProblems(server, mix, request, answer)));
    const isSame =
      Bun.deepEquals(comparable(target, answer), comparable(target, expected)) ||
      onlyNamesTheTextType(target, request, expected, answer) ||
      (!hasExtras && mayDifferWithExtras(request, expected)) ||
      isFromNotCompressing(target, expected, answer) ||
      (isExplainedByDev(target, expected) && answer.status === expected.status);
    if (!isSame) found.push(`differs from start:\n${difference(expected, answer)}`);
    const isAllowed = (problem: string) => target === "dev" && DEV_MAY.includes(problem);
    return found.filter((problem) => !isAllowed(problem)).map((problem) => `${target} ${problem}`);
  });
  const changed = after.flatMap((count, i) => (count === before[i] ? [] : [servers[i - 1]?.target ?? "a rewrite"]));
  return [...(await Promise.all(problems)).flat(), ...changed.map((name) => `${name} lets another site change data`)];
}

describe("any mix of settings, on every way to run a site", () => {
  const seeds = testSeeds([989844413, 3108213783]);
  while (seeds.length < Number(Bun.env.BLOODJET_MIXES ?? 0)) seeds.push(Math.floor(Math.random() * 2 ** 32));

  test.each(seeds)(
    "BLOODJET_SEED=%d",
    async (seed) => {
      const rand = mulberry32(seed);
      const on = new Set(CHOICES.filter(() => rand() < 0.5));
      const { state: backend, server } = serveBackend();
      const root = await mkProject("t1-mix", MIXED_FILES);
      linkDirSync(resolve(import.meta.dir, "../node_modules/evlog"), join(root, "node_modules/evlog"));
      const servers = await serveEverywhere(root, {
        // A site with live connections can't be built for Vercel.
        targets: [...TARGETS.filter((target) => target !== "vercel" || !on.has("realtime")), ...OTHER_WAYS],
        binaryIn: "elsewhere",
        env: { SETTINGS: [...on].join(), BACKEND: server.url.origin },
        envOf: {
          "start without NODE_ENV": { NODE_ENV: undefined },
          [WITHOUT_EXTRAS]: { SETTINGS: [...withoutExtras(on)].join() },
          dev: { NODE_ENV: undefined },
        },
      });
      const base = on.has("basePath") ? "/app" : "";
      const mix: Mix = { servers, base, guardsPages: on.has("members"), on, backend };
      const report = new Map<string, string>();
      try {
        const newcomer = { Host: OWN_HOST, Origin: `https://${OWN_HOST}` };
        const known = { ...newcomer, Cookie: "who=visitor-1" };
        // With the other last slash a page only redirects, which the random requests try too.
        const pagePath = (path: string) => (on.has("trailingSlash") ? path.replace(/(.)\/$/, "$1") : path);
        const paths = MIXED_PATHS.map(pagePath);
        for (const path of paths) {
          for (const [method, headers] of [
            ["GET", newcomer],
            ["GET", known],
            ["HEAD", newcomer],
            ["POST", known],
          ] as const) {
            const problems = await findMixProblems(mix, { method, path: base + path, headers });
            for (const problem of problems) if (!report.has(problem)) report.set(problem, `${method} ${base}${path}`);
          }
        }
        // On Vercel a proxy of theirs reads the line first, and the one in these tests is no copy of it.
        const readers = { ...mix, servers: servers.filter(({ target }) => target !== "vercel") };
        for (const request of oddRequests(`${base}${pagePath("/private/")}`, `${base}${pagePath("/shared/fine/")}`)) {
          for (const problem of await findMixProblems(readers, request)) {
            if (!report.has(problem)) report.set(problem, JSON.stringify(request));
          }
        }
        for (let i = 0; i < REQUESTS_PER_SEED && report.size < MOST_PROBLEMS; i++) {
          const request = randomRequest(rand, paths, OWN_HOST);
          if (rand() < 0.9) request.path = request.path.replace(/^\//, `${base}/`);
          if (rand() < 0.6) request.headers.Cookie = `who=visitor-${i}${rand() < 0.2 ? "; member=yes" : ""}`;
          const isNew = async (candidate: WireRequest) =>
            (await findMixProblems(mix, candidate)).some((problem) => !report.has(problem));
          if (!(await isNew(request))) continue;
          const smallest = await smallestCase(request, simplerRequests, isNew);
          for (const problem of await findMixProblems(mix, smallest)) {
            if (!report.has(problem)) report.set(problem, JSON.stringify(smallest));
          }
        }
      } finally {
        for (const { process: child } of servers) child.kill("SIGKILL");
        await Promise.all(servers.map(({ process: child }) => child.exited));
        await server.stop(true);
      }
      const lines = [...report].map(([problem, request]) => `${request}: ${problem}`);
      expect(lines.join("\n"), `with ${[...on].join(", ")}`).toBe("");
    },
    // A server takes long to start on Windows, and this starts one for every way.
    IS_WIN ? 300_000 : 120_000,
  );
});

describe("a page is guarded however its address is spelled", () => {
  // "é" as one letter, which is how a request arrives, and as an "e" with an accent after it.
  const one = "\u00e9";
  const two = "e\u0301";
  const page = (title: string, more = "") => `meta: { title: "${title}", description: "About" }${more}`;
  const text = (title: string) => `<main><h1>${title}</h1></main>`;
  const feed = `feed: { title: "News", date: "2026-01-01" }`;
  const spelledSite = `
    import { defineCollection } from "bloodjet/content";
    const row = (slug, title) => ({ slug, data: { title, date: "2026-01-01" }, body: "# " + title });
    const notes = defineCollection({ load: () => [row("r${one}el", "Real")], basePath: "/notes" });
    const guarded = defineCollection({ load: () => [row("hushed-note", "Hushed")], basePath: "/caf${two}" });
    const news = await notes.feedItems();
    export default {
      origin: "https://${OWN_HOST}",
      middleware: {
        match: ["/caf${one}", "/th${two}", "/people/${one}ve", "/items/${one}ve"],
        handle: (req, ctx, next) => (ctx.cookies.get("member") === "yes" ? next() : new Response("Members only", { status: 401 })),
      },
      llms: { full: true, sections: { "/r${two}sum${two}": "Applications" } },
      feeds: { rss: { title: "All", description: "News" }, atom: { title: "Open", description: "News", prefix: "/r${two}sum${two}" }, json: { title: "Notes", description: "News", items: news } },
      sitemap: { exclude: ["/cach${two}"], extra: [{ path: "/r${two}sum${two}/extra/" }] },
      redirects: [{ from: "/anci${two}n/:id", to: "/r${two}sum${two}/" }],
      rewrites: [{ from: "/r${two}${two}crit/", to: "/r${two}sum${two}/" }],
      headers: [{ match: "/r${two}sum${two}/*", set: { "X-Rule": "yes" } }],
      visitor: null, pages: [
        { path: "/", ${page("Home")}, body: <main><h1>Home</h1></main> },
        { path: "/r${two}sum${two}/", ${page("Open")}, ${feed}, body: <main>{(await notes.all()).filter((note) => note.slug === "r${one}el").map((note) => <a href={note.url}>Real</a>)}</main> },
        { path: "/cach${two}/", ${page("Unlisted")}, body: ${text("Unlisted")} },
        { path: "/caf${two}/hushed-two/", ${page("Hushed")}, ${feed}, body: ${text("Hushed")} },
        { path: "/caf${one}/hushed-one/", ${page("Hushed")}, ${feed}, body: ${text("Hushed")} },
        { path: "/CAF${two.toUpperCase()}/hushed-upper/", ${page("Hushed")}, ${feed}, body: ${text("Hushed")} },
        { path: "/th${two}/hushed-live/", ${page("Hushed")}, render: () => ${text("Hushed")} },
        {
          path: "/items/[id]/hushed/",
          ${page("Item")},
          sitemap: { params: () => [{ id: "${two}ve" }, { id: "${one}ve" }] },
          render: () => ${text("Hushed")},
        },
        ...(await notes.pages()),
        ...(await guarded.pages()),
      ],
    };`;
  const FILES_IN_EVERY_SPELLING = {
    "site.tsx": spelledSite,
    [`routes/caf${two}/hushed-file/page.tsx`]: `export const meta = { title: "Hushed" }; export default () => ${text("Hushed")};`,
    "routes/people/[name]/hushed/page.tsx": `export const meta = { title: "Hushed" };
      export const staticParams = () => [{ name: "${two}ve" }];
      export default () => ${text("Hushed")};`,
    "routes/about/page.tsx": `export const meta = { title: "About" }; export default () => ${text("About")};`,
  };
  const GUARDED = [
    `/caf${one}/hushed-two/`,
    `/caf${one}/hushed-one/`,
    `/CAF${one.toUpperCase()}/hushed-upper/`,
    `/th${one}/hushed-live/`,
    `/items/${one}ve/hushed/`,
    `/caf${one}/hushed-note/`,
    `/caf${one}/hushed-file/`,
    `/people/${one}ve/hushed/`,
  ];

  test("no file or address of any target tells a stranger its text, its title or where it is", async () => {
    const root = await mkProject("t1-spelling", FILES_IN_EVERY_SPELLING);
    const servers = await serveEverywhere(root, { targets: [...TARGETS, "dev"], binaryIn: "routes" });
    try {
      const built = scanFiles("**/*", { cwd: join(root, "dist"), dot: true }).map((file) => `/${file}`);
      const spellings = GUARDED.flatMap((path) => [path, path.normalize("NFD"), path.replace(/\/$/, ".md")]);
      const asked = [...new Set([...built, ...spellings, "/"].map((path) => encodeURI(path)))];
      const ask = (server: Server, path: string, headers: Record<string, string> = {}) =>
        send(server, { method: "GET", path, headers: { Host: OWN_HOST, ...headers } });
      const told: string[] = [];
      for (const server of servers) {
        for (const path of asked) {
          const { body, headers } = await ask(server, path);
          if (/hushed/i.test(body + JSON.stringify(headers))) told.push(`${server.target} ${decodeURI(path)}`);
        }
      }
      expect(told).toEqual([]);

      for (const server of servers) {
        for (const path of GUARDED) {
          const { status, body } = await ask(server, encodeURI(path), { Cookie: "member=yes" });
          expect({ target: server.target, path, status, isPage: body.includes("Hushed") }).toEqual({
            ...{ target: server.target, path },
            ...{ status: 200, isPage: true },
          });
        }
      }

      const text = async (path: string) => (await ask(servers[0]!, encodeURI(path))).body;
      const at = (path: string) => `https://${OWN_HOST}${encodeURI(path)}`;
      const sitemap = await text("/sitemap.xml");
      expect([...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map(([, address]) => address).sort()).toEqual(
        ["/", "/about/", `/notes/r${one}el/`, `/r${one}sum${one}/`, `/r${one}sum${one}/extra/`].map(at).sort(),
      );
      expect(await text("/atom.xml")).toContain(at(`/r${one}sum${one}/`));
      expect(await text("/feed.json")).toContain(at(`/notes/r${one}el/`));
      expect(await text("/llms.txt")).toContain("## Applications");
      for (const server of servers) {
        const open = await ask(server, encodeURI(`/r${one}sum${one}/`));
        expect(open.body).toContain(`href="/notes/r${one}el/"`);
        expect(open.headers["x-rule"]).toBe("yes");
        expect((await ask(server, encodeURI(`/r${one}${one}crit/`))).body).toBe(open.body);
        const moved = await ask(server, encodeURI(`/anci${one}n/7`));
        expect(moved.headers.location).toBe(encodeURI(`/r${one}sum${one}/`));
      }
    } finally {
      for (const { process: child } of servers) child.kill("SIGKILL");
      await Promise.all(servers.map(({ process: child }) => child.exited));
    }
  }, 60_000);
});

afterAll(cleanup);
